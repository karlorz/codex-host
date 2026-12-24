import { constants, closeSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requireValue } from "./primitives.mjs";

function privatePath(path, directory = false) {
  const info = lstatSync(path);
  requireValue(directory ? info.isDirectory() : info.isFile(), "Private regular path required");
  requireValue(
    process.platform !== "win32" &&
      info.uid === process.getuid() &&
      (info.mode & 0o777) === (directory ? 0o700 : 0o600),
    "Owner-only POSIX storage required",
  );
}

export function readConfig(path) {
  requireValue(isAbsolute(path), "Absolute config path required");
  privatePath(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = readFileSync(fd);
    requireValue(bytes.length <= 16384, "Config too large");
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

export function openStore(directory, initial) {
  requireValue(isAbsolute(directory), "Absolute isolated data directory required");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  privatePath(directory, true);
  const path = join(directory, "connector.sqlite");
  try {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  privatePath(path);
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE;
      PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL); COMMIT;`);
    const row = db.prepare("SELECT body FROM state WHERE id=1").get();
    let state = row ? JSON.parse(row.body) : initial;
    requireValue(
      state.version === 1 &&
        state.configDigest === initial.configDigest &&
        state.bindingId === initial.bindingId &&
        Array.isArray(state.requests),
      "Store scope or credentials changed",
    );
    const put = db.prepare("INSERT OR REPLACE INTO state(id,body) VALUES(1,?)");
    put.run(JSON.stringify(state));
    return {
      get: () => structuredClone(state),
      update(fn) {
        const next = structuredClone(state);
        const result = fn(next);
        put.run(JSON.stringify(next));
        state = next;
        return structuredClone(result);
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
