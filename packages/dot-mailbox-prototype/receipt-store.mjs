import * as fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { MailboxError } from "./mailbox.mjs";

const MAX_BYTES = 2 * 1024 * 1024;
const lockVersion = "offline-mailbox-owner/v1";
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const fail = (code) => {
  throw new MailboxError(code);
};

function absent(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function privateFile(file, maxBytes = MAX_BYTES) {
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.size > maxBytes ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    fail("INVALID_STORAGE");
  return stat;
}

function ownerRecord(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    fail("STORE_LOCKED");
  }
  if (
    !record ||
    Object.keys(record).sort().join() !== "id,pid,version" ||
    record.version !== lockVersion ||
    !Number.isSafeInteger(record.pid) ||
    record.pid < 1 ||
    typeof record.id !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(record.id)
  )
    fail("STORE_LOCKED");
  return record;
}

// The hard-link claim pins the inspected inode through guarded removal.
function removeDeadOwner(lock) {
  privateFile(lock, 1024);
  const inspected = fs.readFileSync(lock, "utf8");
  if (!absent(ownerRecord(inspected).pid)) fail("STORE_LOCKED");
  const canonical = fs.lstatSync(lock);
  const prefix = `${path.basename(lock)}.`;
  for (const name of fs.readdirSync(path.dirname(lock))) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(?:publish|claim)-(\d+)-[0-9a-f-]{36}$/u.exec(name.slice(prefix.length));
    if (!match || !absent(Number(match[1]))) continue;
    const auxiliary = path.join(path.dirname(lock), name);
    const identity = privateFile(auxiliary, 1024);
    if (
      !sameFile(canonical, identity) ||
      fs.readFileSync(auxiliary, "utf8") !== inspected ||
      !sameFile(canonical, fs.lstatSync(lock))
    )
      fail("STORE_LOCKED");
    fs.unlinkSync(auxiliary);
  }
  const claim = `${lock}.claim-${process.pid}-${randomUUID()}`;
  let claimed = false;
  try {
    fs.linkSync(lock, claim);
    claimed = true;
    const pinned = privateFile(claim, 1024);
    if (
      fs.readFileSync(claim, "utf8") !== inspected ||
      pinned.nlink !== 2 ||
      !sameFile(pinned, fs.lstatSync(lock))
    )
      fail("STORE_LOCKED");
    fs.unlinkSync(lock);
  } finally {
    if (claimed) fs.unlinkSync(claim);
  }
}

export function openReceiptStore({ directory, create = false, beforeReplace } = {}) {
  if (
    typeof directory !== "string" ||
    !path.isAbsolute(directory) ||
    typeof create !== "boolean" ||
    (beforeReplace !== undefined && typeof beforeReplace !== "function")
  )
    fail("INVALID_STORAGE_PATH");
  const stat = fs.lstatSync(directory);
  const real = fs.realpathSync(directory);
  const root = fs.realpathSync(os.tmpdir());
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    !real.startsWith(`${root}${path.sep}`) ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    fail("INVALID_STORAGE_PATH");
  const file = path.join(real, "receipts.json");
  const lock = path.join(real, "receipts.lock");
  const id = randomUUID();
  const ownership = `${JSON.stringify({ version: lockVersion, pid: process.pid, id })}\n`;
  const publication = `${lock}.publish-${process.pid}-${id}`;
  let owns = false;
  let closed = false;
  let poisoned = false;
  let lockIdentity;

  function checkOwner() {
    if (closed || poisoned) fail("STORAGE_CLOSED");
    try {
      if (
        !sameFile(lockIdentity, privateFile(lock, 1024)) ||
        fs.readFileSync(lock, "utf8") !== ownership
      )
        fail("STORE_LOCKED");
    } catch (error) {
      poisoned = true;
      throw error;
    }
  }
  function publish() {
    const fd = fs.openSync(publication, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, ownership);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(publication, lock);
      owns = true;
      lockIdentity = fs.lstatSync(lock);
    } finally {
      fs.unlinkSync(publication);
    }
  }
  function close() {
    if (closed) return;
    closed = true;
    if (owns) {
      if (
        !sameFile(lockIdentity, privateFile(lock, 1024)) ||
        fs.readFileSync(lock, "utf8") !== ownership
      )
        fail("STORE_LOCKED");
      fs.unlinkSync(lock);
      owns = false;
    }
  }
  try {
    try {
      publish();
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      removeDeadOwner(lock);
      publish();
    }
    const store = {
      load() {
        checkOwner();
        try {
          privateFile(file);
          return JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (error) {
          if (error.code === "ENOENT" && create) {
            if (fs.readdirSync(real).some((name) => name !== "receipts.lock"))
              fail("INVALID_STORAGE");
            return null;
          }
          if (error.code === "ENOENT") fail("STORAGE_MISSING");
          if (error instanceof MailboxError) throw error;
          fail("INVALID_STORAGE");
        }
      },
      save(snapshot) {
        checkOwner();
        const bytes = `${JSON.stringify(snapshot)}\n`;
        if (Buffer.byteLength(bytes) > MAX_BYTES) fail("STORAGE_CAPACITY");
        const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
        let fd;
        let created = false;
        try {
          fd = fs.openSync(temporary, "wx", 0o600);
          created = true;
          fs.writeFileSync(fd, bytes);
          fs.fsyncSync(fd);
          fs.closeSync(fd);
          fd = undefined;
          beforeReplace?.();
          checkOwner();
          fs.renameSync(temporary, file);
          created = false;
        } catch (error) {
          poisoned = true;
          throw new MailboxError("STORAGE_ERROR", error.message);
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
          if (created) fs.unlinkSync(temporary);
        }
      },
      close,
    };
    return Object.freeze(store);
  } catch (error) {
    close();
    if (error instanceof MailboxError) throw error;
    throw new MailboxError(error.code === "EEXIST" ? "STORE_LOCKED" : "STORAGE_ERROR");
  }
}
