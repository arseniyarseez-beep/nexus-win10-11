import { WebSocketServer, WebSocket } from "ws";
import { randomUUID, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { URL } from "node:url";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";

const { Pool } = pg;
const PORT = Number(process.env.PORT || 8787);
const JWT_SECRET = process.env.JWT_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error("JWT_SECRET must be set to a random value of at least 32 characters");
if (!DATABASE_URL) throw new Error("DATABASE_URL is required (PostgreSQL)");

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === "disable" ? false : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_SIZE || 5)
});
await pool.query(`
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  username VARCHAR(24) NOT NULL,
  username_key VARCHAR(24) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS messages (
  id BIGSERIAL PRIMARY KEY,
  room_name VARCHAR(48) NOT NULL,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username VARCHAR(24) NOT NULL,
  body VARCHAR(1000) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS messages_room_id_idx ON messages(room_name, id DESC);
`);

const server = createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const allowed = (process.env.ALLOWED_ORIGINS || "").split(",").map(x=>x.trim()).filter(Boolean);
  if (!allowed.length || allowed.includes(origin)) res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader("Vary","Origin");
  res.setHeader("Access-Control-Allow-Headers","content-type,authorization");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const json = (status, data) => { res.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});res.end(JSON.stringify(data)); };
  if (url.pathname === "/health") return json(200,{ok:true,service:"nexus-signaling",version:"0.3.0"});
  if (url.pathname === "/api/ice" && req.method === "GET") {
    const iceServers = [{urls:(process.env.STUN_URLS || "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302").split(",").map(x=>x.trim()).filter(Boolean)}];
    if (process.env.TURN_SECRET && process.env.TURN_URLS) {
      const expiry = Math.floor(Date.now()/1000) + 6*60*60;
      const username = `${expiry}:nexus`;
      const credential = createHmac("sha1",process.env.TURN_SECRET).update(username).digest("base64");
      iceServers.push({urls:process.env.TURN_URLS.split(",").map(x=>x.trim()).filter(Boolean),username,credential});
    }
    return json(200,{iceServers});
  }
  if (url.pathname === "/api/register" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const username = cleanText(body.username,24);
      const password = String(body.password || "");
      if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) return json(400,{error:"Никнейм: 3–24 символа, латиница, цифры и _"});
      if (password.length < 10 || password.length > 128) return json(400,{error:"Пароль должен содержать от 10 до 128 символов"});
      const hash = await bcrypt.hash(password,12);
      const id = randomUUID();
      await pool.query("INSERT INTO users(id,username,username_key,password_hash) VALUES($1,$2,$3,$4)",[id,username,username.toLowerCase(),hash]);
      return json(201,authResponse({id,username}));
    } catch (e) {
      if (e.code === "23505") return json(409,{error:"Такой никнейм уже занят"});
      console.error("register",e); return json(500,{error:"Не удалось создать аккаунт"});
    }
  }
  if (url.pathname === "/api/login" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const key = cleanText(body.username,24).toLowerCase();
      const result = await pool.query("SELECT id,username,password_hash FROM users WHERE username_key=$1",[key]);
      const user = result.rows[0];
      if (!user || !(await bcrypt.compare(String(body.password || ""),user.password_hash))) return json(401,{error:"Неверный никнейм или пароль"});
      return json(200,authResponse(user));
    } catch (e) { console.error("login",e); return json(500,{error:"Ошибка входа"}); }
  }
  if (url.pathname === "/api/me" && req.method === "GET") {
    const user = verifyToken(req.headers.authorization?.replace(/^Bearer\s+/i,""));
    return user ? json(200,{user}) : json(401,{error:"Требуется вход"});
  }
  json(404,{error:"Not found"});
});

function authResponse(user) {
  const token = jwt.sign({sub:user.id,username:user.username},JWT_SECRET,{expiresIn:"30d",issuer:"nexus"});
  return {token,user:{id:user.id,username:user.username}};
}
function verifyToken(token) {
  try { const d=jwt.verify(token,JWT_SECRET,{issuer:"nexus"}); return {id:d.sub,username:d.username}; } catch { return null; }
}
function cleanText(value,max=80) { return String(value ?? "").replace(/[<>]/g,"").trim().slice(0,max); }
async function readBody(req) {
  let raw=""; for await (const chunk of req) { raw+=chunk; if(raw.length>16384) throw new Error("Payload too large"); }
  try { return JSON.parse(raw || "{}"); } catch { throw new Error("Invalid JSON"); }
}

const wss = new WebSocketServer({noServer:true,maxPayload:64*1024});
const rooms = new Map();
function send(ws,payload) { if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify(payload)); }
function broadcast(room,payload,exceptId=null) { for(const peer of room.values()) if(peer.id!==exceptId) send(peer.ws,payload); }
server.on("upgrade",(req,socket,head)=>{
  const url=new URL(req.url,`http://${req.headers.host || "localhost"}`);
  if(url.pathname!=="/ws"){socket.destroy();return;}
  const user=verifyToken(url.searchParams.get("token"));
  if(!user){socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");socket.destroy();return;}
  wss.handleUpgrade(req,socket,head,ws=>{ws.user=user;wss.emit("connection",ws,req);});
});
wss.on("connection",ws=>{
  ws.id=randomUUID();ws.room=null;ws.isAlive=true;ws.lastChatAt=0;
  ws.on("pong",()=>ws.isAlive=true);
  ws.on("message",async raw=>{
    let msg;try{msg=JSON.parse(raw.toString())}catch{return}
    if(!msg||typeof msg.type!=="string")return;
    if(msg.type==="join"){
      const roomName=cleanText(msg.room,48);
      if(!/^[a-zA-Z0-9_-]{2,48}$/.test(roomName))return send(ws,{type:"error",message:"Название комнаты: 2–48 символов (латиница, цифры, _ и -)"});
      if(ws.room)return send(ws,{type:"error",message:"Ты уже находишься в комнате"});
      if(!rooms.has(roomName))rooms.set(roomName,new Map());
      const room=rooms.get(roomName);
      if(room.size>=8)return send(ws,{type:"error",message:"В комнате достигнут лимит 8 участников"});
      const peers=[...room.values()].map(p=>({id:p.id,name:p.user.username,mic:p.mic,sharing:p.sharing}));
      ws.room=roomName;ws.mic=false;ws.sharing=false;
      room.set(ws.id,{id:ws.id,user:ws.user,ws,mic:false,sharing:false});
      const history=await pool.query("SELECT id,username,body,created_at FROM messages WHERE room_name=$1 ORDER BY id DESC LIMIT 100",[roomName]);
      send(ws,{type:"joined",id:ws.id,room:roomName,peers,history:history.rows.reverse().map(m=>({id:m.id,name:m.username,text:m.body,at:m.created_at}))});
      broadcast(room,{type:"peer-joined",id:ws.id,name:ws.user.username,mic:false,sharing:false},ws.id);
      broadcast(room,{type:"system",text:`${ws.user.username} подключился`});
      return;
    }
    const room=ws.room&&rooms.get(ws.room);if(!room)return;
    if(msg.type==="signal"){
      const target=room.get(String(msg.to));
      if(!target||!msg.data||typeof msg.data!=="object")return;
      send(target.ws,{type:"signal",from:ws.id,data:msg.data});
    } else if(msg.type==="chat"){
      const now=Date.now();if(now-ws.lastChatAt<450)return;ws.lastChatAt=now;
      const body=cleanText(msg.text,1000);if(!body)return;
      try{
        const result=await pool.query("INSERT INTO messages(room_name,user_id,username,body) VALUES($1,$2,$3,$4) RETURNING id,created_at",[ws.room,ws.user.id,ws.user.username,body]);
        broadcast(room,{type:"chat",id:ws.user.id,name:ws.user.username,text:body,at:result.rows[0].created_at,messageId:result.rows[0].id});
      }catch(e){console.error("message persistence",e);send(ws,{type:"error",message:"Не удалось сохранить сообщение"});}
    } else if(msg.type==="state"){
      const peer=room.get(ws.id);if(!peer)return;
      peer.mic=!!msg.mic;peer.sharing=!!msg.sharing;
      broadcast(room,{type:"state",id:ws.id,mic:peer.mic,sharing:peer.sharing},ws.id);
    } else if(msg.type==="leave"){
      leaveRoom(ws);
    }
  });
  ws.on("close",()=>leaveRoom(ws));
});
function leaveRoom(ws){
  if(!ws.room)return;const roomName=ws.room,room=rooms.get(roomName);
  if(room){room.delete(ws.id);broadcast(room,{type:"peer-left",id:ws.id});broadcast(room,{type:"system",text:`${ws.user.username} отключился`});if(!room.size)rooms.delete(roomName);}
  ws.room=null;
}
const heartbeat=setInterval(()=>{for(const ws of wss.clients){if(!ws.isAlive){ws.terminate();continue;}ws.isAlive=false;ws.ping()}},30000);
wss.on("close",()=>clearInterval(heartbeat));
server.listen(PORT,"0.0.0.0",()=>console.log(`NEXUS server listening on ${PORT}`));
process.on("SIGTERM",async()=>{clearInterval(heartbeat);server.close();await pool.end();process.exit(0)});
