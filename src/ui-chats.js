import path from "node:path";
import { mkdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

export async function openChats(storage) {
  await mkdir(storage, { recursive: true });
  const db = new DatabaseSync(path.join(storage, "chats.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, chat INTEGER NOT NULL REFERENCES chats(id),
      role TEXT NOT NULL, text TEXT NOT NULL, runId TEXT
    );
    CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat, id);
    INSERT OR IGNORE INTO chats(id, title) VALUES(1, 'First chat');`);
  const find = db.prepare("SELECT id, title FROM chats WHERE id=?");
  const transcript = db.prepare("SELECT role, text, runId FROM messages WHERE chat=? ORDER BY id");
  const recent = db.prepare("SELECT role, text FROM messages WHERE chat=? ORDER BY id DESC LIMIT 6");
  const insert = db.prepare("INSERT INTO messages(chat,role,text,runId) VALUES(?,?,?,?)");
  return {
    list: () => db.prepare("SELECT id, title FROM chats ORDER BY id").all(),
    create(title) {
      const id = Number(db.prepare("INSERT INTO chats(title) VALUES(?)").run(title).lastInsertRowid);
      return find.get(id);
    },
    get(id) {
      const chat = find.get(Number(id));
      if (!chat) throw Object.assign(new Error("Chat not found."), { status: 404 });
      // The first chat adopts existing run folders in place, including older CLI runs.
      return { ...chat, output: chat.id === 1 ? storage : path.join(storage, "chats", String(chat.id)) };
    },
    messages: (id) => transcript.all(id),
    context: (id) => recent.all(id).reverse(),
    add: (id, role, text, runId = null) => insert.run(id, role, text.slice(0, 12000), runId),
    close: () => db.close(),
  };
}
