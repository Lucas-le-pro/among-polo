const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// === Constants ===
const W = 800, H = 580;
const PLAYER_R = 14;
const PLAYER_SPEED = 3;
const MARCO_VISION = 45;
const CREW_VISION = 110;
const POLO_DURATION = 1800;
const TAG_RANGE = 32;
const KILL_RANGE = 45;
const TASK_RANGE = 40;
const MARCO_COOLDOWN = 3500;
const KILL_COOLDOWN = 15000;

// === Map generation ===
function generateMap() {
  const walls = [];
  // Outer walls
  walls.push({ x: 0,     y: 0,     w: W,  h: 22 });
  walls.push({ x: 0,     y: H-22,  w: W,  h: 22 });
  walls.push({ x: 0,     y: 0,     w: 22, h: H  });
  walls.push({ x: W-22,  y: 0,     w: 22, h: H  });

  // Random internal walls — 5 to 8 walls
  const candidates = [
    { x: 160, y: 80,  w: 18, h: 160 },
    { x: 420, y: 40,  w: 18, h: 180 },
    { x: 260, y: 290, w: 200, h: 18 },
    { x: 590, y: 180, w: 18, h: 200 },
    { x: 100, y: 390, w: 160, h: 18 },
    { x: 510, y: 380, w: 18, h: 160 },
    { x: 350, y: 140, w: 18, h: 100 },
    { x: 680, y: 80,  w: 18, h: 130 },
    { x: 200, y: 460, w: 130, h: 18 },
    { x: 450, y: 240, w: 120, h: 18 },
  ];
  const count = 5 + Math.floor(Math.random() * 4);
  const shuffled = candidates.sort(() => Math.random() - 0.5).slice(0, count);
  walls.push(...shuffled);
  return walls;
}

function generateTasks(walls) {
  const spots = [
    { x: 100, y: 60,  label: 'Panneau A' },
    { x: 360, y: 60,  label: 'Panneau B' },
    { x: 660, y: 60,  label: 'Panneau C' },
    { x: 700, y: 320, label: 'Panneau D' },
    { x: 600, y: 510, label: 'Panneau E' },
    { x: 350, y: 510, label: 'Panneau F' },
    { x: 100, y: 510, label: 'Panneau G' },
    { x: 460, y: 320, label: 'Panneau H' },
  ];
  return spots.map((s, i) => ({ id: i, ...s, done: false }));
}

function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

function collides(x, y, walls) {
  for (const w of walls) {
    if (x - PLAYER_R < w.x + w.w && x + PLAYER_R > w.x &&
        y - PLAYER_R < w.y + w.h && y + PLAYER_R > w.y) return true;
  }
  return false;
}

function safeSpawn(walls) {
  let x, y, tries = 0;
  do {
    x = 50 + Math.random() * (W - 100);
    y = 50 + Math.random() * (H - 100);
    tries++;
  } while (collides(x, y, walls) && tries < 200);
  return { x, y };
}

// === Rooms ===
const rooms = {};

function createRoom(id) {
  const walls = generateMap();
  return {
    id,
    state: 'lobby',
    players: {},
    walls,
    tasks: generateTasks(walls),
    bodies: [],
    votes: {},
    voteTimer: null,
    marcoId: null,
    impostorIds: [],
    winner: null,
  };
}

function assignRoles(room) {
  const ids = Object.keys(room.players).sort(() => Math.random() - 0.5);

  // Marco
  room.marcoId = ids[0];
  const marco = room.players[ids[0]];
  marco.role = 'marco';
  marco.vision = MARCO_VISION;
  const ms = safeSpawn(room.walls);
  marco.x = ms.x; marco.y = ms.y;
  marco.taggedCount = 0;

  // Impostors
  const impostorCount = ids.length >= 6 ? 2 : 1;
  room.impostorIds = [];
  for (let i = 1; i <= impostorCount && i < ids.length; i++) {
    room.players[ids[i]].role = 'impostor';
    room.players[ids[i]].vision = CREW_VISION;
    room.impostorIds.push(ids[i]);
  }

  // Crewmates
  for (let i = 1 + impostorCount; i < ids.length; i++) {
    room.players[ids[i]].role = 'crewmate';
    room.players[ids[i]].vision = CREW_VISION;
  }

  // Spawn all non-marco players
  for (let i = 1; i < ids.length; i++) {
    const s = safeSpawn(room.walls);
    room.players[ids[i]].x = s.x;
    room.players[ids[i]].y = s.y;
  }
}

function checkWin(room) {
  if (room.state !== 'playing') return;
  const all = Object.values(room.players);
  const marco = room.players[room.marcoId];
  const alive = all.filter(p => p.alive && !p.tagged);
  const aliveCrewmates = alive.filter(p => p.role === 'crewmate');
  const aliveImpostors = alive.filter(p => p.role === 'impostor');

  // Marco wins: tagged enough players
  const needed = Math.max(2, Math.floor((all.length - 1) * 0.5));
  if (marco && marco.taggedCount >= needed) { endGame(room, 'marco'); return; }
  // Marco wins: only impostors left (crewmates all done)
  if (aliveCrewmates.length === 0 && room.impostorIds.length > 0 && aliveImpostors.length === 0) {
    endGame(room, 'marco'); return;
  }

  // All tasks done → crewmates win
  if (room.tasks.every(t => t.done)) { endGame(room, 'crewmates'); return; }

  // All impostors ejected → crewmates win
  if (room.impostorIds.length > 0 && aliveImpostors.length === 0) { endGame(room, 'crewmates'); return; }

  // Impostors >= crewmates → impostors win
  if (aliveImpostors.length > 0 && aliveCrewmates.length > 0 && aliveImpostors.length >= aliveCrewmates.length) { endGame(room, 'impostors'); return; }
}

function endGame(room, winner) {
  room.state = 'ended';
  room.winner = winner;
  // Strip sensitive role info for non-impostors — reveal all at end
  io.to(room.id).emit('gameEnd', { winner, players: room.players });
}

function startVoting(room, callerId) {
  if (room.state !== 'playing') return;
  room.state = 'voting';
  room.votes = {};
  if (room.voteTimer) clearTimeout(room.voteTimer);

  const alivePlayers = Object.values(room.players).filter(p => p.alive && !p.tagged);
  io.to(room.id).emit('votingStart', {
    callerId,
    players: alivePlayers,
    duration: 30,
  });

  room.voteTimer = setTimeout(() => resolveVote(room), 30000);
}

function countVotes(room) {
  const counts = {};
  for (const v of Object.values(room.votes)) counts[v] = (counts[v] || 0) + 1;
  return counts;
}

function resolveVote(room) {
  if (room.state !== 'voting') return;
  if (room.voteTimer) { clearTimeout(room.voteTimer); room.voteTimer = null; }

  const counts = countVotes(room);
  let maxVotes = 0, ejected = null, tie = false;
  for (const [id, c] of Object.entries(counts)) {
    if (id === 'skip') continue;
    if (c > maxVotes) { maxVotes = c; ejected = id; tie = false; }
    else if (c === maxVotes) { tie = true; }
  }

  if (tie || !ejected) {
    io.to(room.id).emit('voteResult', { ejected: null, tie: true });
  } else {
    const p = room.players[ejected];
    if (p) {
      p.alive = false;
      io.to(room.id).emit('voteResult', {
        ejected,
        ejectedName: p.name,
        ejectedRole: p.role,
        tie: false,
      });
    }
  }

  room.state = 'playing';
  setTimeout(() => {
    io.to(room.id).emit('votingEnd');
    checkWin(room);
  }, 4000);
}

// === Socket.IO ===
io.on('connection', (socket) => {
  console.log('Connected:', socket.id);

  socket.on('joinRoom', ({ roomId, name }) => {
    const rid = (roomId || 'POLO').toUpperCase().slice(0, 8);
    if (!rooms[rid]) rooms[rid] = createRoom(rid);
    const room = rooms[rid];

    if (room.state !== 'lobby') {
      socket.emit('joinError', 'Partie déjà en cours !');
      return;
    }

    room.players[socket.id] = {
      id: socket.id,
      name: (name || 'Joueur').slice(0, 15),
      x: W / 2,
      y: H / 2,
      color: `hsl(${Math.floor(Math.random() * 360)}, 70%, 60%)`,
      role: 'crewmate',
      vision: CREW_VISION,
      alive: true,
      tagged: false,
      taggedCount: 0,
      meetings: 1,
      lastMarco: 0,
      lastKill: 0,
    };

    socket.join(rid);
    socket.roomId = rid;
    socket.emit('joined', {
      playerId: socket.id,
      roomId: rid,
      walls: room.walls,
      tasks: room.tasks,
      players: room.players,
    });
    io.to(rid).emit('playerList', room.players);
  });

  socket.on('startGame', () => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'lobby') return;
    if (Object.keys(room.players).length < 2) {
      socket.emit('joinError', 'Il faut au moins 2 joueurs !');
      return;
    }
    assignRoles(room);
    room.state = 'playing';

    for (const [id, player] of Object.entries(room.players)) {
      io.to(id).emit('gameStart', {
        role: player.role,
        vision: player.vision,
        players: room.players,
        walls: room.walls,
        tasks: room.tasks,
        marcoId: room.marcoId,
        impostorIds: player.role === 'impostor' ? room.impostorIds : [],
      });
    }
  });

  socket.on('move', ({ dx, dy }) => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive || p.tagged) return;

    let nx = p.x + dx * PLAYER_SPEED;
    let ny = p.y + dy * PLAYER_SPEED;
    nx = Math.max(PLAYER_R + 22, Math.min(W - PLAYER_R - 22, nx));
    ny = Math.max(PLAYER_R + 22, Math.min(H - PLAYER_R - 22, ny));

    if (!collides(nx, ny, room.walls)) {
      p.x = nx;
      p.y = ny;
    } else if (!collides(nx, p.y, room.walls)) {
      p.x = nx;
    } else if (!collides(p.x, ny, room.walls)) {
      p.y = ny;
    }

    // Tag detection (Marco only)
    if (p.role === 'marco') {
      for (const [id, other] of Object.entries(room.players)) {
        if (id !== socket.id && other.alive && !other.tagged && dist(p, other) < TAG_RANGE) {
          other.tagged = true;
          p.taggedCount++;
          io.to(room.id).emit('playerTagged', { taggedId: id, taggedName: other.name, total: p.taggedCount });
          checkWin(room);
        }
      }
    }

    io.to(room.id).emit('playerMoved', { id: socket.id, x: p.x, y: p.y });
  });

  socket.on('marco', () => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || p.role !== 'marco') return;

    const now = Date.now();
    if (now - p.lastMarco < MARCO_COOLDOWN) return;
    p.lastMarco = now;

    const poloPlayers = [];
    for (const [id, other] of Object.entries(room.players)) {
      if (id !== socket.id && other.alive && !other.tagged) {
        poloPlayers.push({ id, x: other.x, y: other.y });
      }
    }

    io.to(room.id).emit('marcoShout', {
      marcoX: p.x, marcoY: p.y,
      poloPlayers,
      duration: POLO_DURATION,
    });
  });

  socket.on('kill', ({ targetId }) => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'playing') return;
    const killer = room.players[socket.id];
    const target = room.players[targetId];
    if (!killer || killer.role !== 'impostor' || !killer.alive) return;
    if (!target || !target.alive || target.tagged || target.role === 'marco' || target.role === 'impostor') return;
    if (dist(killer, target) > KILL_RANGE) return;

    const now = Date.now();
    if (now - killer.lastKill < KILL_COOLDOWN) return;
    killer.lastKill = now;

    target.alive = false;
    room.bodies.push({ id: targetId, x: target.x, y: target.y, name: target.name });
    io.to(room.id).emit('playerKilled', { killerId: socket.id, targetId, bodyX: target.x, bodyY: target.y, bodyName: target.name });
    checkWin(room);
  });

  socket.on('reportBody', () => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive) return;
    // Check if near a body
    const nearBody = room.bodies.find(b => dist(p, b) < 60);
    if (!nearBody) return;
    startVoting(room, socket.id);
  });

  socket.on('emergencyMeeting', () => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive || p.meetings <= 0) return;
    p.meetings = 0;
    startVoting(room, socket.id);
  });

  socket.on('vote', ({ targetId }) => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'voting') return;
    const p = room.players[socket.id];
    if (!p || !p.alive || room.votes[socket.id] !== undefined) return;

    room.votes[socket.id] = targetId;
    io.to(room.id).emit('voteUpdate', { voterId: socket.id, counts: countVotes(room) });

    const eligible = Object.values(room.players).filter(pl => pl.alive && !pl.tagged);
    if (Object.keys(room.votes).length >= eligible.length) resolveVote(room);
  });

  socket.on('doTask', ({ taskId }) => {
    const room = rooms[socket.roomId];
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive || p.tagged || p.role === 'marco' || p.role === 'impostor') return;
    const task = room.tasks[taskId];
    if (!task || task.done) return;
    if (dist(p, task) > TASK_RANGE) return;

    task.done = true;
    const progress = room.tasks.filter(t => t.done).length / room.tasks.length;
    io.to(room.id).emit('taskDone', { taskId, playerId: socket.id, progress });
    checkWin(room);
  });

  socket.on('disconnect', () => {
    const room = rooms[socket.roomId];
    if (!room) return;
    delete room.players[socket.id];
    io.to(room.id).emit('playerLeft', socket.id);
    if (Object.keys(room.players).length === 0) delete rooms[socket.roomId];
    else if (room.state === 'voting') {
      const eligible = Object.values(room.players).filter(p => p.alive && !p.tagged);
      if (Object.keys(room.votes).length >= eligible.length) resolveVote(room);
    }
  });
});

const PORT = process.env.PORT || 3002;
server.listen(PORT, () => console.log(`Among Polo on port ${PORT}`));
