// src/vs-room.js
// One Durable Object per Versus room. The target player lives only here and is
// never sent to clients until the round is over.
//
// A room holds up to MAX_PLAYERS. The host (slot 0) creates it, others join with
// the PIN or an invite link, and the host starts the game once at least two are
// in. Players make moves over plain HTTP (via the Worker) and each hold a
// WebSocket to the room; every state change is pushed to all sockets. Sockets
// use the hibernation API, so an idle room costs nothing while connections stay open.

import { DurableObject } from "cloudflare:workers";
import { compareGuess } from "../public/js/compare.js";

const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_PLAYERS = 4;
// Every round opens after a countdown, so everyone starts typing together
const COUNTDOWN_MS = 3000;

const ok = (body) => ({ status: 200, body });
const err = (status, error) => ({ status, body: { error } });

const newPlayer = (id, slot) => ({ id, slot, guesses: 0, forfeited: false, left: false });
// Still racing for the target this round
const isActive = (p) => !p.forfeited && !p.left;
const presentCount = (room) => room.players.filter((p) => !p.left).length;
// Rounds open at starts_at; rooms from before the countdown have none
const roundOpen = (room) => Date.now() >= (room.starts_at || 0);
// The room creator hosts; if they leave mid-game the next seat takes over, so
// someone can always start the next round.
const hostSlot = (room) =>
  Math.min(...room.players.filter((p) => !p.left).map((p) => p.slot), MAX_PLAYERS);

export class VsRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keepalive pings are answered without waking the object
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async #load() {
    const room = (await this.ctx.storage.get("room")) || null;
    // Rooms created before multi-player support stored a fixed host/challenger pair
    if (room && !room.players) {
      room.players = [newPlayer(room.host_id, 0)];
      room.players[0].guesses = room.host_guess_count || 0;
      if (room.challenger_id) {
        room.players.push({ ...newPlayer(room.challenger_id, 1), guesses: room.challenger_guess_count || 0 });
      }
      const slotOf = { host: 0, challenger: 1 };
      room.winner = room.winner ? slotOf[room.winner] : null;
      room.round_over = room.winner !== null;
      room.win_by = room.forfeited_by ? "forfeit" : room.winner !== null ? "guess" : null;
      if (room.forfeited_by) room.players[slotOf[room.forfeited_by]].forfeited = true;
    }
    return room;
  }

  async #save(room) {
    await this.ctx.storage.put("room", room);
  }

  #playerOf(room, playerId) {
    if (!playerId) return null;
    return room.players.find((p) => p.id === playerId) || null;
  }

  // Everything a client may see. Player ids are secrets (they authorize moves),
  // so only slots go out. The target is only revealed once the round is over.
  #publicState(room) {
    return {
      pin: room.pin,
      mode: room.mode,
      starters_only: room.starters_only,
      started: room.started,
      round: room.round,
      max_players: MAX_PLAYERS,
      host_slot: hostSlot(room),
      players: room.players
        .map((p) => ({ slot: p.slot, guess_count: p.guesses, forfeited: p.forfeited, left: p.left }))
        .sort((a, b) => a.slot - b.slot),
      round_over: room.round_over,
      // Clients count down to starts_at; server_now lets them ignore clock skew
      starts_at: room.starts_at || 0,
      server_now: Date.now(),
      winner: room.winner,
      win_by: room.win_by,
      target_player: room.round_over ? room.target : null,
    };
  }

  #broadcast(room) {
    const message = JSON.stringify({ type: "state", ...this.#publicState(room) });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // Socket already closing; its client will reconnect and get fresh state
      }
    }
  }

  #closeSockets(code, reason) {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(code, reason);
      } catch {
        // Already closed
      }
    }
  }

  // Ends the round once one player or fewer is still racing. The last one standing
  // wins when everyone else has given up or left.
  #settleIfDecided(room) {
    if (room.round_over || !room.started) return;
    const active = room.players.filter(isActive);
    if (active.length > 1) return;
    room.round_over = true;
    room.winner = active.length === 1 ? active[0].slot : null;
    room.win_by = "forfeit";
  }

  // WebSocket upgrade, forwarded by the Worker from /api/vs/ws/:pin?player_id=
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const room = await this.#load();
    if (!room) return new Response("Room not found", { status: 404 });
    if (!this.#playerOf(room, new URL(request.url).searchParams.get("player_id"))) {
      return new Response("Not in this room", { status: 403 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ type: "state", ...this.#publicState(room) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage() {
    // Clients only send keepalive pings, which the auto-response handles
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed
    }
  }

  // Returns null if a room already exists under this PIN, so the caller can retry.
  async create({ pin, mode, startersOnly, hostId, target }) {
    if (await this.#load()) return null;
    const room = {
      pin,
      mode: mode === "stats" ? "stats" : "classic",
      starters_only: !!startersOnly,
      target,
      players: [newPlayer(hostId, 0)],
      round_over: false,
      winner: null,
      win_by: null,
      started: false,
      round: 1,
    };
    await this.#save(room);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    return { ...this.#publicState(room), slot: 0 };
  }

  async join(playerId) {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    if (!playerId) return err(400, "Missing player id");

    let player = this.#playerOf(room, playerId);
    if (player?.left) {
      // Coming back after leaving: sit out the current round, play from the next
      player.left = false;
      player.forfeited = room.started && !room.round_over;
      await this.#save(room);
      this.#broadcast(room);
    } else if (!player) {
      const present = room.players.filter((p) => !p.left);
      if (present.length >= MAX_PLAYERS) return err(409, "Room is full");
      const taken = new Set(present.map((p) => p.slot));
      const slot = [...Array(MAX_PLAYERS).keys()].find((s) => !taken.has(s));
      // A slot freed by someone who left is reused by the newcomer
      room.players = room.players.filter((p) => p.slot !== slot);
      // Joining mid-round races for the current target; joining a decided round
      // shows its result and plays from the next one
      player = newPlayer(playerId, slot);
      room.players.push(player);
      await this.#save(room);
      this.#broadcast(room);
    }
    return ok({ ...this.#publicState(room), slot: player.slot });
  }

  async start(playerId) {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    const player = this.#playerOf(room, playerId);
    if (!player || player.slot !== hostSlot(room)) return err(403, "Only the host can start the game");
    if (room.started) return ok(this.#publicState(room));
    if (presentCount(room) < 2) return err(409, "Wait for at least one more player");
    room.started = true;
    room.starts_at = Date.now() + COUNTDOWN_MS;
    await this.#save(room);
    this.#broadcast(room);
    return ok(this.#publicState(room));
  }

  async status() {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    return ok(this.#publicState(room));
  }

  async guess(playerId, guessPlayer) {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    const player = this.#playerOf(room, playerId);
    if (!player || player.left) return err(403, "Not in this room");
    if (!room.started) return err(409, "Game has not started");
    if (!roundOpen(room)) return err(409, "The round hasn't started yet");

    const row = compareGuess(guessPlayer, room.target, room.mode);
    // Guesses made after the round is decided, or after giving up, are still
    // scored but don't count
    if (!room.round_over && !player.forfeited) {
      player.guesses += 1;
      if (row.correct) {
        room.round_over = true;
        room.winner = player.slot;
        room.win_by = "guess";
      }
      await this.#save(room);
      this.#broadcast(room);
    }
    return ok({ row, ...this.#publicState(room) });
  }

  async hintTarget(playerId) {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    if (!this.#playerOf(room, playerId)) return err(403, "Not in this room");
    if (!roundOpen(room)) return err(409, "The round hasn't started yet");
    return ok({ id: room.target.id, team: room.target.team, mode: room.mode, round: room.round });
  }

  async rematch(playerId, target) {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    const player = this.#playerOf(room, playerId);
    if (!player || player.slot !== hostSlot(room)) return err(403, "Only the host can start a rematch");
    if (!room.round_over) return err(409, "This round is still being played");
    if (presentCount(room) < 2) return err(409, "Wait for at least one more player");

    room.players = room.players.filter((p) => !p.left);
    for (const p of room.players) Object.assign(p, { guesses: 0, forfeited: false });
    Object.assign(room, {
      target,
      round_over: false,
      winner: null,
      win_by: null,
      round: room.round + 1,
      starts_at: Date.now() + COUNTDOWN_MS,
    });
    await this.#save(room);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    this.#broadcast(room);
    return ok(this.#publicState(room));
  }

  async forfeit(playerId) {
    const room = await this.#load();
    if (!room) return err(404, "Room not found");
    const player = this.#playerOf(room, playerId);
    if (!player || player.left) return err(403, "Not in this room");

    if (room.started && !room.round_over && !player.forfeited) {
      player.forfeited = true;
      this.#settleIfDecided(room);
      await this.#save(room);
      this.#broadcast(room);
    }
    return ok(this.#publicState(room));
  }

  // Before the game starts a guest's seat is freed, and the host leaving closes the
  // room. Once it has started, leaving counts as giving up for the rest of the game.
  async leave(playerId) {
    const room = await this.#load();
    if (!room) return ok({ left: true });
    const player = this.#playerOf(room, playerId);
    if (!player) return ok({ left: true });

    if (!room.started && player.slot === hostSlot(room)) {
      this.#closeSockets(4410, "Host closed the room");
      await this.ctx.storage.deleteAll();
      return ok({ left: true });
    }

    if (!room.started) {
      room.players = room.players.filter((p) => p !== player);
    } else {
      player.left = true;
      this.#settleIfDecided(room);
    }
    await this.#save(room);
    this.#broadcast(room);
    return ok({ left: true });
  }

  async alarm() {
    this.#closeSockets(4404, "Room expired");
    await this.ctx.storage.deleteAll();
  }
}
