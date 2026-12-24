const MAX_PLAYERS = 6;
const MAX_ROOMS = 60;
const ROOM_TTL = 7 * 24 * 60 * 60 * 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return [...bytes].map((b) => chars[b % chars.length]).join("");
}
function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeName(name) {
  return String(name || "Viajante").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 22) || "Viajante";
}
function safeClass(id) {
  return ["guardian", "engineer", "mystic", "tactician"].includes(id) ? id : "guardian";
}
async function passwordRecord(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 120000, hash: "SHA-256" }, key, 256);
  return { salt: [...salt].map(x => x.toString(16).padStart(2, "0")).join(""), hash: [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, "0")).join("") };
}
async function verifyPassword(password, record) {
  if (!record) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(record.salt.match(/.{2}/g).map(x => parseInt(x, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 120000, hash: "SHA-256" }, key, 256);
  const actual = [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, "0")).join("");
  return actual === record.hash;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ online: true, service: "Battleworld RPG Cloud Rooms", version: "1.0.0" });
    if (url.pathname !== "/ws" && url.pathname !== "/ws2") return json({ service: "Battleworld RPG Cloud Rooms", websocket: "/ws", websocket_test: "/ws2", health: "/health" });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const namespace = url.pathname === "/ws2" ? "battleworld-independent-test-rooms" : "battleworld-global-rooms";
    console.log("WS_ROUTE", JSON.stringify({ path: url.pathname, namespace, upgrade: request.headers.get("Upgrade") }));
    const id = env.ROOMS.idFromName(namespace);
    try {
      const response = await env.ROOMS.get(id).fetch(request);
      console.log("WS_DO_RESPONSE", JSON.stringify({ path: url.pathname, status: response.status, websocket: !!response.webSocket }));
      return response;
    } catch (error) {
      console.error("WS_ROUTE_ERROR", error?.stack || String(error));
      return json({ type: "room_error", message: "Falha interna ao iniciar WebSocket." }, 500);
    }
  }
};

export class BattleworldRooms {
  constructor(state) {
    this.state = state;
    this.rooms = null;
    this.ready = this.state.blockConcurrencyWhile(async () => {
      this.rooms = (await this.state.storage.get("rooms")) || {};
    });
  }
  async persist() {
    await this.state.storage.put("rooms", this.rooms);
  }
  sockets() {
    return this.state.getWebSockets();
  }
  connectedIds(code) {
    const ids = new Set();
    for (const ws of this.sockets()) {
      try {
        const a = ws.deserializeAttachment();
        if (a?.code === code) ids.add(a.playerId);
      } catch {}
    }
    return ids;
  }
  roomView(room) {
    const connected = this.connectedIds(room.code);
    return {
      code: room.code,
      hostId: room.hostId,
      maxPlayers: MAX_PLAYERS,
      inviteUrls: [],
      players: Object.values(room.players).map(p => ({
        id: p.id, name: p.name, classId: p.classId, connected: connected.has(p.id)
      }))
    };
  }
  send(ws, data) {
    try { ws.send(JSON.stringify(data)); } catch {}
  }
  sendRoom(room, data) {
    for (const ws of this.sockets()) {
      try {
        if (ws.deserializeAttachment()?.code === room.code) this.send(ws, data);
      } catch {}
    }
  }
  broadcastRoom(room) {
    this.sendRoom(room, { type: "room_update", room: this.roomView(room) });
  }
  async joined(ws, room, player) {
    ws.serializeAttachment({ code: room.code, playerId: player.id });
    this.send(ws, {
      type: "room_joined", room: this.roomView(room), playerId: player.id,
      resumeToken: player.resumeToken, proposals: room.proposals, chat: room.chat, gameState: room.gameState
    });
    await this.persist();
    this.broadcastRoom(room);
  }
  async fetch(request) {
    await this.ready;
    console.log("DO_FETCH_START", JSON.stringify({ upgrade: request.headers.get("Upgrade") }));
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    // Use Durable Objects' hibernation WebSocket API. It keeps sockets
    // visible to getWebSockets() and dispatches messages to the class handlers.
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ code: "", playerId: "" });
    console.log("DO_FETCH_ACCEPTED");
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, raw) {
    console.log("DO_WS_MESSAGE_RECEIVED", typeof raw === "string" ? raw.slice(0, 500) : "binary");
    try {
      await this.handleWebSocketMessage(ws, raw);
    } catch (error) {
      const detail = String(error?.stack || error?.message || error).slice(0, 1800);
      console.error("DO_WS_MESSAGE_ERROR", detail);
      this.send(ws, { type: "room_error", message: "DIAGNOSTIC: " + detail });
    }
  }
  async handleWebSocketMessage(ws, raw) {
    await this.ready;
    let message;
    try { message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)); }
    catch { return this.send(ws, { type: "room_error", message: "Mensagem inválida." }); }
    const type = message?.type;

    if (type === "create_room") {
      const password = String(message.password || "");
      if (password.length < 4 || password.length > 40) return this.send(ws, { type: "room_error", message: "A senha deve ter entre 4 e 40 caracteres." });
      const activeRooms = Object.values(this.rooms).filter(r => Date.now() - r.updatedAt < ROOM_TTL);
      if (activeRooms.length >= MAX_ROOMS) return this.send(ws, { type: "room_error", message: "Limite temporário de salas atingido." });
      let code = randomCode();
      while (this.rooms[code]) code = randomCode();
      const id = crypto.randomUUID();
      const player = { id, resumeToken: randomToken(), name: safeName(message.name), classId: safeClass(message.classId) };
      const room = {
        code, password: await passwordRecord(password), hostId: id,
        players: { [id]: player }, proposals: [], chat: [], gameState: null, createdAt: Date.now(), updatedAt: Date.now()
      };
      this.rooms[code] = room;
      await this.joined(ws, room, player);
      return;
    }

    if (type === "join_room") {
      const code = String(message.code || "").toUpperCase();
      const room = this.rooms[code];
      if (!room || Date.now() - room.updatedAt > ROOM_TTL) return this.send(ws, { type: "room_error", message: "Sala não encontrada ou expirada." });
      if (!await verifyPassword(String(message.password || ""), room.password)) return this.send(ws, { type: "room_error", message: "Senha incorreta." });
      if (!room.players || Object.keys(room.players).length >= MAX_PLAYERS) return this.send(ws, { type: "room_error", message: "Esta sala já está cheia." });
      const id = crypto.randomUUID();
      const player = { id, resumeToken: randomToken(), name: safeName(message.name), classId: safeClass(message.classId) };
      room.players[id] = player; room.updatedAt = Date.now();
      await this.joined(ws, room, player);
      this.sendRoom(room, { type: "chat_update", chat: room.chat });
      return;
    }

    if (type === "resume_room") {
      const code = String(message.code || "").toUpperCase();
      const room = this.rooms[code], player = room?.players?.[String(message.playerId || "")];
      if (!room || !player || player.resumeToken !== String(message.token || "")) return this.send(ws, { type: "room_error", message: "Sessão expirada. Entre novamente com código e senha." });
      for (const old of this.sockets()) {
        try {
          const a = old.deserializeAttachment();
          if (a?.code === code && a?.playerId === player.id && old !== ws) old.close(4001, "Sessão reconectada");
        } catch {}
      }
      room.updatedAt = Date.now();
      await this.joined(ws, room, player);
      return;
    }

    let attachment;
    try { attachment = ws.deserializeAttachment(); } catch {}
    const room = attachment?.code ? this.rooms[attachment.code] : null;
    const player = room?.players?.[attachment?.playerId];
    if (!room || !player) return this.send(ws, { type: "room_error", message: "Você não está em uma sala." });

    if (type === "state_update") {
      if (player.id !== room.hostId) return this.send(ws, { type: "room_error", message: "Somente o anfitrião pode atualizar a campanha." });
      if (!message.state || typeof message.state !== "object" || JSON.stringify(message.state).length > 500000) return;
      room.gameState = message.state;
      room.updatedAt = Date.now(); await this.persist();
      this.sendRoom(room, { type: "game_state", state: room.gameState });
      return;
    }
    if (type === "proposal") {
      if (!message.action || !["choice", "combat", "item", "stat", "action"].includes(message.action.type)) return;
      if (room.proposals.length >= 20) return this.send(ws, { type: "room_error", message: "Muitas propostas pendentes." });
      room.proposals.push({
        id: crypto.randomUUID(), playerId: player.id, playerName: player.name,
        action: { type: message.action.type, value: String(message.action.value || "").slice(0, 60) },
        label: String(message.label || "Sugestão de ação").replace(/[<>]/g, "").slice(0, 120), createdAt: Date.now()
      });
      room.updatedAt = Date.now(); await this.persist();
      this.sendRoom(room, { type: "proposal_update", proposals: room.proposals });
      return;
    }
    if (type === "resolve_proposal") {
      if (player.id !== room.hostId) return;
      room.proposals = room.proposals.filter(p => p.id !== message.proposalId);
      room.updatedAt = Date.now(); await this.persist();
      this.sendRoom(room, { type: "proposal_update", proposals: room.proposals });
      return;
    }
    if (type === "chat") {
      const text = String(message.text || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 300);
      if (!text) return;
      room.chat.push({ name: player.name, text, at: Date.now() });
      room.chat = room.chat.slice(-40); room.updatedAt = Date.now();
      await this.persist();
      this.sendRoom(room, { type: "chat_update", chat: room.chat });
      return;
    }
    if (type === "leave_room") {
      delete room.players[player.id];
      if (room.hostId === player.id) room.hostId = Object.keys(room.players)[0] || "";
      ws.serializeAttachment({ code: "", playerId: "" });
      this.send(ws, { type: "room_left" });
      room.updatedAt = Date.now(); await this.persist();
      this.broadcastRoom(room);
    }
  }
  async webSocketClose(ws) {
    await this.ready;
    let a; try { a = ws.deserializeAttachment(); } catch {}
    const room = a?.code ? this.rooms[a.code] : null;
    if (room) this.broadcastRoom(room);
  }
  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
