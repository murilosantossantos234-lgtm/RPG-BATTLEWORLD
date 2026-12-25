const MAX_PLAYERS = 6;
const MAX_ROOMS = 60;
const ROOM_TTL = 7 * 24 * 60 * 60 * 1000;
const PASSWORD_ITERATIONS = 100000;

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
function heroDefaults(classId) {
  const values = {
    guardian: { hp: 132, maxHp: 132, energy: 75, maxEnergy: 75, level: 1, might: 7, tech: 2, mystic: 1, charisma: 2 },
    engineer: { hp: 96, maxHp: 96, energy: 110, maxEnergy: 110, level: 1, might: 3, tech: 7, mystic: 1, charisma: 2 },
    mystic: { hp: 102, maxHp: 102, energy: 120, maxEnergy: 120, level: 1, might: 2, tech: 2, mystic: 7, charisma: 3 },
    tactician: { hp: 108, maxHp: 108, energy: 100, maxEnergy: 100, level: 1, might: 3, tech: 3, mystic: 1, charisma: 7 }
  };
  return { ...values[safeClass(classId)], inventory: { medkit: 2 }, equipment: [] };
}
async function passwordRecord(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PASSWORD_ITERATIONS, hash: "SHA-256" }, key, 256);
  return { salt: [...salt].map(x => x.toString(16).padStart(2, "0")).join(""), hash: [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, "0")).join("") };
}
async function verifyPassword(password, record) {
  if (!record) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = Uint8Array.from(record.salt.match(/.{2}/g).map(x => parseInt(x, 16)));
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: PASSWORD_ITERATIONS, hash: "SHA-256" }, key, 256);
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
      battle: room.battle ? { id: room.battle.id, enemy: room.battle.enemy, feed: room.battle.feed, turn: room.battle.turn, heroes: Object.values(room.battle.heroes).map(h => ({ playerId: h.playerId, name: h.name, classId: h.classId, hp: h.hp, maxHp: h.maxHp, energy: h.energy, maxEnergy: h.maxEnergy, guard: h.guard, defeated: h.defeated })) } : null,
      inviteUrls: [],
      players: Object.values(room.players).map(p => ({
        id: p.id, name: p.name, classId: p.classId, connected: connected.has(p.id)
      }))
    };
  }
  send(ws, data) {
    try {
      ws.send(JSON.stringify(data));
      return true;
    } catch (error) {
      console.error("DO_WS_SEND_ERROR", JSON.stringify({ type: data?.type, error: error?.stack || String(error) }));
      return false;
    }
  }
  sendRoom(room, data) {
    const sockets = this.sockets();
    const recipients = [];
    const failedRecipients = [];
    const diagnostics = [];
    for (const ws of sockets) {
      let attachment;
      try {
        attachment = ws.deserializeAttachment();
        if (attachment?.code !== room.code) continue;
        const readyState = ws.readyState;
        const bufferedAmount = ws.bufferedAmount;
        if (readyState !== 1) {
          failedRecipients.push(attachment.playerId);
          diagnostics.push({ playerId: attachment.playerId, readyState, bufferedAmount, sent: false, reason: "socket_not_open" });
          continue;
        }
        const sent = this.send(ws, data);
        if (sent) recipients.push(attachment.playerId);
        else failedRecipients.push(attachment.playerId);
        diagnostics.push({ playerId: attachment.playerId, readyState, bufferedAmount, sent, reason: sent ? null : "send_threw" });
      } catch (error) {
        failedRecipients.push(attachment?.playerId || "unknown");
        diagnostics.push({ playerId: attachment?.playerId || "unknown", sent: false, reason: "attachment_or_send_error", error: String(error) });
        console.error("DO_WS_ATTACHMENT_ERROR", error?.stack || String(error));
      }
    }
    this.lastBroadcastDiagnostics = diagnostics;
    console.log("DO_ROOM_BROADCAST", JSON.stringify({
      code: room.code,
      type: data?.type,
      sockets: sockets.length,
      recipients,
      failedRecipients,
      diagnostics
    }));
    return recipients;
  }
  broadcastRoom(room) {
    this.sendRoom(room, { type: "room_update", room: this.roomView(room) });
  }
  async joined(ws, room, player) {
    ws.serializeAttachment({ code: room.code, playerId: player.id });
    this.send(ws, {
      type: "room_joined", room: this.roomView(room), playerId: player.id,
      resumeToken: player.resumeToken, proposals: room.proposals, chat: room.chat, gameState: room.gameState, playerState: { ...player.profile, classId: player.classId }, battle: room.battle || null
    });
    await this.persist();
    this.broadcastRoom(room);
  }
  async fetch(request) {
    await this.ready;
    console.log("DO_FETCH_START", JSON.stringify({ upgrade: request.headers.get("Upgrade") }));
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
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
      console.error("DO_WS_MESSAGE_ERROR", error?.stack || String(error));
      this.send(ws, { type: "room_error", message: "Erro interno ao processar mensagem." });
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
      const player = { id, resumeToken: randomToken(), name: safeName(message.name), classId: safeClass(message.classId), profile: heroDefaults(safeClass(message.classId)) };
      const room = {
        code, password: await passwordRecord(password), hostId: id,
        players: { [id]: player }, proposals: [], chat: [], gameState: null, battle: null, createdAt: Date.now(), updatedAt: Date.now()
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
      const player = { id, resumeToken: randomToken(), name: safeName(message.name), classId: safeClass(message.classId), profile: heroDefaults(safeClass(message.classId)) };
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

    if (type === "player_state_update") {
      if (!message.profile || typeof message.profile !== "object") return;
      const p = player.profile || (player.profile = heroDefaults(player.classId));
      const incoming = message.profile;
      for (const key of ["hp", "maxHp", "energy", "maxEnergy", "level", "might", "tech", "mystic", "charisma"]) {
        if (Number.isFinite(incoming[key])) p[key] = Math.max(0, Math.min(99999, Math.floor(incoming[key])));
      }
      if (incoming.inventory && typeof incoming.inventory === "object") {
        p.inventory = { ...(p.inventory || {}) };
        for (const key of ["medkit"]) if (Number.isFinite(incoming.inventory[key])) p.inventory[key] = Math.max(0, Math.min(999, Math.floor(incoming.inventory[key])));
      }
      if (Array.isArray(incoming.equipment)) p.equipment = incoming.equipment.filter(x => ["armor"].includes(x)).slice(0, 8);
      room.updatedAt = Date.now(); await this.persist();
      this.sendRoom(room, { type: "player_state", playerId: player.id, profile: p });
      return;
    }
    if (type === "battle_start") {
      console.log("DO_BATTLE_START", JSON.stringify({ code: room.code, playerId: player.id, hostId: room.hostId, playerCount: Object.keys(room.players).length }));
      if (player.id !== room.hostId) {
        console.warn("DO_BATTLE_START_REJECTED_NOT_HOST", JSON.stringify({ code: room.code, playerId: player.id }));
        return this.send(ws, { type: "room_error", message: "Somente o anfitrião pode iniciar a batalha." });
      }
      const enemy = message.enemy;
      if (!enemy || typeof enemy !== "object" || !Number.isFinite(enemy.hp) || enemy.hp <= 0) {
        console.warn("DO_BATTLE_START_REJECTED_ENEMY", JSON.stringify({ code: room.code, enemy }));
        return this.send(ws, { type: "room_error", message: "Dados do inimigo inválidos para iniciar a batalha." });
      }
      const heroes = {};
      for (const p of Object.values(room.players)) {
        const profile = p.profile || heroDefaults(p.classId);
        heroes[p.id] = { playerId: p.id, name: p.name, classId: p.classId, hp: profile.hp, maxHp: profile.maxHp, energy: profile.energy, maxEnergy: profile.maxEnergy, might: profile.might, tech: profile.tech, mystic: profile.mystic, charisma: profile.charisma, inventory: { ...(profile.inventory || {}) }, equipment: [...(profile.equipment || [])], guard: false, defeated: profile.hp <= 0, acted: false };
      }
      room.battle = { id: crypto.randomUUID(), enemy: { name: String(enemy.name || "Ameaça").slice(0, 80), icon: String(enemy.icon || "☠️").slice(0, 8), hp: Math.min(100000, Math.floor(enemy.hp)), maxHp: Math.min(100000, Math.floor(enemy.hp)), damage: Math.max(1, Math.min(999, Math.floor(enemy.damage || 8))), defense: Math.max(0, Math.min(999, Math.floor(enemy.defense || 0))) }, heroes, feed: [String(enemy.intro || "A batalha começou.").slice(0, 180)], turn: 1, status: "active" };
      room.updatedAt = Date.now(); await this.persist();
      console.log("DO_BATTLE_CREATED", JSON.stringify({ code: room.code, battleId: room.battle.id, heroCount: Object.keys(heroes).length }));
      const recipients = this.sendRoom(room, { type: "battle_update", battle: room.battle });
      this.send(ws, { type: "battle_started", battleId: room.battle.id, heroCount: Object.keys(heroes).length, broadcastRecipients: recipients, expectedPlayers: Object.keys(room.players), broadcastDiagnostics: this.lastBroadcastDiagnostics || [] });
      return;
    }
    if (type === "battle_action") {
      const battle = room.battle;
      const hero = battle?.heroes?.[player.id];
      if (!battle || battle.status !== "active" || !hero || hero.defeated) return;
      const action = String(message.action || "");
      let damage = 0, note = "";
      const enemy = battle.enemy;
      if (action === "attack") damage = 8 + hero.might * 2 + hero.level;
      else if (action === "skill") {
        const cost = 30;
        if (hero.energy < cost) return this.send(ws, { type: "room_error", message: "Energia insuficiente." });
        hero.energy -= cost;
        const stat = hero.classId === "engineer" ? hero.tech : hero.classId === "mystic" ? hero.mystic : hero.classId === "tactician" ? hero.charisma : hero.might;
        damage = 15 + stat * 3 + hero.level * 2;
      } else if (action === "guard") {
        hero.guard = true; hero.energy = Math.min(hero.maxEnergy, hero.energy + 12);
        note = hero.name + " assume uma postura defensiva.";
      } else if (action === "item") {
        if ((hero.inventory.medkit || 0) < 1) return this.send(ws, { type: "room_error", message: "Sem kits de estabilização." });
        hero.inventory.medkit--; const healed = Math.min(45, hero.maxHp - hero.hp); hero.hp += healed;
        note = hero.name + " recupera " + healed + " PV.";
      } else return;
      if (damage > 0) {
        damage = Math.max(1, damage - enemy.defense);
        enemy.hp = Math.max(0, enemy.hp - damage);
        note = hero.name + " causa " + damage + " de dano.";
      }
      battle.feed.push(note); battle.feed = battle.feed.slice(-30);
      if (enemy.hp <= 0) {
        battle.status = "won";
        battle.feed.push(enemy.name + " foi derrotado!");
      } else {
        const living = Object.values(battle.heroes).filter(h => !h.defeated);
        const target = living[(battle.turn - 1) % living.length] || hero;
        let received = Math.max(1, enemy.damage - (target.guard ? Math.ceil(enemy.damage * .62) : 0) - (target.equipment.includes("armor") ? 4 : 0));
        target.guard = false; target.hp = Math.max(0, target.hp - received); target.energy = Math.min(target.maxEnergy, target.energy + 5);
        battle.feed.push(enemy.name + " ataca " + target.name + ": " + received + " de dano.");
        if (target.hp <= 0) { target.defeated = true; battle.feed.push(target.name + " foi derrotado, mas a equipe continua."); }
        if (Object.values(battle.heroes).every(h => h.defeated)) { battle.status = "lost"; battle.feed.push("Toda a equipe foi derrotada."); }
        battle.turn++;
      }
      const current = player.profile || (player.profile = heroDefaults(player.classId));
      for (const key of ["hp", "energy"]) current[key] = hero[key];
      current.inventory = { ...hero.inventory };
      room.updatedAt = Date.now();
      await this.persist();
      const battleRecipients = this.sendRoom(room, { type: "battle_update", battle });
      const stateRecipients = this.sendRoom(room, { type: "player_state", playerId: player.id, profile: current });
      console.log("DO_BATTLE_ACTION_APPLIED", JSON.stringify({
        code: room.code,
        battleId: battle.id,
        playerId: player.id,
        action,
        enemyHp: battle.enemy.hp,
        status: battle.status,
        battleRecipients,
        stateRecipients
      }));
      this.send(ws, {
        type: "battle_action_result",
        battleId: battle.id,
        playerId: player.id,
        action,
        enemyHp: battle.enemy.hp,
        status: battle.status,
        broadcastRecipients: battleRecipients
      });
      return;
    }
    if (type === "state_update") {
      // Todos os participantes podem enviar decisões e atualizações da campanha.
      // A identidade do jogador vem do WebSocket autenticado, nunca do payload.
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
