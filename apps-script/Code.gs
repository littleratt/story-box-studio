/**
 * Story Box — Studio back end (Google Apps Script)
 *
 * Keeps the story library in a Google Drive folder called "Story Box":
 *   Story Box/library.json          which stories exist, their chapters and covers, which figure plays what
 *   Story Box/stories/<story id>/   the MP3 chapters and cover picture of each story
 *   Story Box/firmware/             box software updates uploaded from the Studio
 *   Story Box/messages/             messages the kids recorded on the box
 *   Story Box/family/               recordings family sent, until they are made into a story or deleted
 *
 * Three kinds of callers, each with its own secret key:
 *   - the Studio page (STUDIO_KEY): create stories, upload chapters and covers, assign figures
 *   - the Story Box itself (BOX_KEY): read the list of stories, download files, report what it has seen,
 *     hand in messages the kids recorded on the box
 *   - the family recording page (FAMILY_KEY, made by the Studio): hand in a new recording
 * The box key can only read story files, report the box's own status and hand in a message from the kids.
 * The family key can only add a recording. It can't list, play, change or delete anything.
 *
 * One-time setup: run setup() from the editor, then Deploy > New deployment > Web app,
 * "Execute as: Me", "Who has access: Anyone". See SETUP.md.
 */

const P = PropertiesService.getScriptProperties();
const CHUNK = 2 * 1024 * 1024;  // upload piece size (Drive needs multiples of 256 KB)

// Limits for the family link, in case it ever ends up in the wrong hands.
const FAMILY_MAX_SIZE = 25 * 1024 * 1024;  // one recording
const FAMILY_MAX_WAITING = 60;             // recordings waiting in the Studio
const FAMILY_MAX_PER_DAY = 60;             // uploads started per day, by everyone together

// Messages the kids record on the box: at most a minute each.
const MESSAGE_MAX_SIZE = 2 * 1024 * 1024 + 1024;
const MESSAGES_MAX_WAITING = 100;          // in the Studio

// Settings for the box: [smallest, largest, used when a Studio page doesn't send it].
// startVolume 0 = the same as last time. restartMinutes: a figure away longer than this starts over, 0 = never.
// darkBelow: the room counts as dark below this much light, 0 = never. nightVolume: percent of the usual volume.
// motion: 0 = off, 1 = pause when tipped over, 2 = also shake or lean for another chapter.
const SETTINGS = { maxVolume: [40, 255], startVolume: [0, 255], autoOffMinutes: [0, 240], dimAfterSeconds: [0, 3600], brightness: [20, 255],
  restartMinutes: [0, 10080, 30], darkBelow: [0, 200, 5], nightVolume: [20, 100, 75], handWake: [0, 1, 1], motion: [0, 2, 2], messages: [0, 1, 1] };

// ---------------------------------------------------------------- setup

function setup() {
  const root = root_();
  ['STUDIO_KEY', 'BOX_KEY'].forEach(function (k) {
    if (!P.getProperty(k)) P.setProperty(k, Utilities.getUuid().replace(/-/g, ''));
  });
  // Touch the Drive REST API once so Google asks for all permissions now, not later.
  UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/about?fields=user',
    { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
  Logger.log('Drive folder: ' + root.getUrl());
  Logger.log('STUDIO_KEY (for the Studio page): ' + P.getProperty('STUDIO_KEY'));
  Logger.log('BOX_KEY (for the Story Box SD card): ' + P.getProperty('BOX_KEY'));
}

// ---------------------------------------------------------------- web entry points

// GET: used by the box (simple for a small device to call).
//   ?a=manifest&k=BOX_KEY
//   ?a=file&k=BOX_KEY&id=FILE_ID&start=0&len=196608   -> that part of the file, as base64 text
function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (!isBoxKey_(p.k)) return text_('ERR bad key');
    if (p.a === 'manifest') return json_(manifest_(lib_()));
    if (p.a === 'file') return text_(fileChunk_(lib_(), p.id, Number(p.start) || 0, Number(p.len) || 196608));
    return text_('ERR unknown action');
  } catch (err) {
    return text_('ERR ' + err.message);
  }
}

// POST: JSON body {key, action, ...}. Used by the Studio page, and by the box for "report".
function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ error: 'bad request' });
  }
  try {
    if (!req || !req.key) return json_({ error: 'bad key' });  // a key that isn't set up must never match
    if (req.key === P.getProperty('FAMILY_KEY')) return json_(family_(req));
    if (req.key === P.getProperty('STUDIO_KEY')) return json_(studio_(req));
    if (isBoxKey_(req.key) && req.action === 'report') return json_(report_(req));
    if (isBoxKey_(req.key) && req.action === 'message') return json_(message_(req));
    return json_({ error: 'bad key' });
  } catch (err) {
    return json_({ error: err.message });
  }
}

// MOVE_KEY is the box's next key while it is being moved (see SETUP.md, "Moving the box").
function isBoxKey_(k) { return !!k && (k === P.getProperty('BOX_KEY') || k === P.getProperty('MOVE_KEY')); }

function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function text_(s) { return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT); }

// ---------------------------------------------------------------- Drive helpers

// Google Drive sometimes fails for a moment. Try 3 times before giving up with an error.
function retry_(what, fn) {
  let last;
  for (let i = 0; i < 3; i++) {
    if (i) Utilities.sleep(1000 * i);
    try { return fn(); } catch (err) { last = err; }
  }
  throw new Error('Google Drive could not open ' + what + ' (' + last.message + ')');
}

// Once the folder and library exist, never replace them with new empty ones because of an error:
// the box would see an empty list. If the folder was really deleted for good, delete the ROOT_ID and
// LIB_ID script properties to start over.
function root_() {
  const id = P.getProperty('ROOT_ID');
  if (id) return retry_('the Story Box folder', function () { return DriveApp.getFolderById(id); });
  const f = DriveApp.createFolder('Story Box');
  P.setProperty('ROOT_ID', f.getId());
  return f;
}

function sub_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function storyFolder_(sid) { return sub_(sub_(root_(), 'stories'), sid); }

function trash_(fileId) {
  if (!fileId) return;
  try { DriveApp.getFileById(fileId).setTrashed(true); } catch (err) { /* already gone */ }
}

// ---------------------------------------------------------------- library.json

function emptyLib_() { return { stories: {}, figures: {}, box: { seen: {} }, inbox: {} }; }

function libFile_() {
  const id = P.getProperty('LIB_ID');
  if (id) {
    const f = retry_('library.json', function () { return DriveApp.getFileById(id); });
    if (f.isTrashed()) throw new Error('library.json is in the Google Drive trash. Restore it there');
    return f;
  }
  const it = root_().getFilesByName('library.json');
  const f = it.hasNext() ? it.next() : root_().createFile('library.json', JSON.stringify(emptyLib_()), 'application/json');
  P.setProperty('LIB_ID', f.getId());
  return f;
}

function lib_() {
  const text = retry_('library.json', function () { return libFile_().getBlob().getDataAsString(); });
  if (!text) throw new Error('library.json is empty. Restore an older version of it in Google Drive');
  const lib = JSON.parse(text);
  const e = emptyLib_();
  lib.stories = lib.stories || e.stories;
  lib.figures = lib.figures || e.figures;
  lib.box = lib.box || e.box;
  lib.box.seen = lib.box.seen || {};
  lib.inbox = lib.inbox || e.inbox;
  return lib;
}

// Read, change and save the library while holding a lock, so two saves can't overwrite each other.
function change_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const lib = lib_();
    const result = fn(lib);
    libFile_().setContent(JSON.stringify(lib));
    return result;
  } finally {
    lock.releaseLock();
  }
}

function cleanUid_(uid) {
  const u = String(uid || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (u.length < 8 || u.length > 20) throw new Error('That figure ID doesn\'t look right: ' + uid);
  return u;
}

function story_(lib, sid) {
  const s = lib.stories[sid];
  if (!s) throw new Error('Story not found');
  return s;
}

function newStory_(lib) {
  const sid = 's' + Date.now().toString(36);
  storyFolder_(sid);
  lib.stories[sid] = { title: '', chapters: [], coverId: null, coverSize: 0, created: Date.now() };
  return sid;
}

// ---------------------------------------------------------------- Studio actions

function studio_(req) {
  switch (req.action) {
    case 'state': return state_();

    case 'saveStory': return change_(function (lib) {
      const sid = req.sid || newStory_(lib);
      const s = story_(lib, sid);
      s.title = String(req.title || 'Untitled story').slice(0, 80);
      s.updated = Date.now();
      return { sid: sid };
    });

    case 'deleteStory': return change_(function (lib) {
      story_(lib, req.sid);
      try { storyFolder_(req.sid).setTrashed(true); } catch (err) {}
      delete lib.stories[req.sid];
      Object.keys(lib.figures).forEach(function (uid) {
        if (lib.figures[uid].storyId === req.sid) lib.figures[uid].storyId = null;
      });
      return { ok: true };
    });

    case 'uploadBegin': return uploadBegin_(req);
    case 'uploadChunk': return uploadChunk_(req);

    case 'addChapter': return change_(function (lib) {
      const s = story_(lib, req.sid);
      // Sent again because the first answer got lost: nothing left to do.
      if (s.chapters.some(function (c) { return c.id === req.fileId; })) return { ok: true };
      const size = DriveApp.getFileById(req.fileId).getSize();
      const ch = { id: req.fileId, size: size, secs: Math.round(Number(req.secs) || 0) };
      const i = req.replaceId ? s.chapters.findIndex(function (c) { return c.id === req.replaceId; }) : Number(req.replace);
      if ((req.replaceId || (req.replace !== undefined && req.replace !== null)) && i >= 0 && i < s.chapters.length) {
        trash_(s.chapters[i].id);
        s.chapters[i] = ch;
      } else {
        s.chapters.push(ch);
      }
      s.updated = Date.now();
      return { ok: true };
    });

    case 'deleteChapter': return change_(function (lib) {
      const s = story_(lib, req.sid);
      const removed = s.chapters.splice(Number(req.index), 1);
      if (removed.length) trash_(removed[0].id);
      s.updated = Date.now();
      return { ok: true };
    });

    case 'moveChapter': return change_(function (lib) {
      const s = story_(lib, req.sid);
      const i = Number(req.index), j = i + Number(req.delta);
      if (i >= 0 && j >= 0 && i < s.chapters.length && j < s.chapters.length) {
        const t = s.chapters[i]; s.chapters[i] = s.chapters[j]; s.chapters[j] = t;
        s.updated = Date.now();
      }
      return { ok: true };
    });

    case 'setCover': return change_(function (lib) {
      const s = story_(lib, req.sid);
      if (s.coverId && s.coverId !== req.fileId) trash_(s.coverId);
      s.coverId = req.fileId;
      s.coverSize = DriveApp.getFileById(req.fileId).getSize();
      s.updated = Date.now();
      return { ok: true };
    });

    case 'setFigure': return change_(function (lib) {
      const uid = cleanUid_(req.uid);
      if (req.storyId) story_(lib, req.storyId);
      const f = lib.figures[uid] || { added: Date.now() };
      f.name = String(req.name || f.name || 'Figure').slice(0, 40);
      f.storyId = req.storyId || null;
      lib.figures[uid] = f;
      return { uid: uid };
    });

    case 'deleteFigure': return change_(function (lib) {
      delete lib.figures[cleanUid_(req.uid)];
      return { ok: true };
    });

    case 'setFirmware': return change_(function (lib) {
      const v = String(req.version || '').trim();
      if (!/^\d+(\.\d+){1,2}$/.test(v)) throw new Error('Version should look like 2.2');
      const meta = JSON.parse(UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' +
        encodeURIComponent(req.fileId) + '?fields=md5Checksum,size',
        { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } }).getContentText());
      if (lib.firmware && lib.firmware.id !== req.fileId) trash_(lib.firmware.id);
      lib.firmware = { v: v, id: req.fileId, size: Number(meta.size), md5: meta.md5Checksum, uploaded: Date.now() };
      return { ok: true };
    });

    // Settings for the box, sent along with the list of stories.
    case 'saveSettings': return change_(function (lib) {
      const set = {}, before = lib.settings || {};
      Object.keys(SETTINGS).forEach(function (k) {
        const limits = SETTINGS[k];
        let given = (req.settings || {})[k];
        if (given === undefined && limits.length > 2) given = before[k] === undefined ? limits[2] : before[k];  // an older Studio page
        const v = Math.round(Number(given));
        if (!(v >= limits[0] && v <= limits[1])) throw new Error('Setting out of range: ' + k);
        set[k] = v;
      });
      lib.settings = set;
      return { ok: true };
    });

    case 'getChapter': {
      const s = story_(lib_(), req.sid);
      const ch = req.id ? s.chapters.filter(function (c) { return c.id === req.id; })[0] : s.chapters[Number(req.index)];
      if (!ch) throw new Error('Chapter not found');
      return { b64: Utilities.base64Encode(DriveApp.getFileById(ch.id).getBlob().getBytes()) };
    }

    // The key inside the family recording link. renew: true makes a new one, so old links stop working.
    case 'familyLink': {
      if (req.renew || !P.getProperty('FAMILY_KEY')) {
        P.setProperty('FAMILY_KEY', Utilities.getUuid().replace(/-/g, ''));
      }
      return { key: P.getProperty('FAMILY_KEY') };
    }

    case 'inboxGet': {
      const rec = recording_(lib_(), req.id);
      return { mime: rec.mime, b64: Utilities.base64Encode(DriveApp.getFileById(rec.fileId).getBlob().getBytes()) };
    }

    // Turn a family recording into a new story, or into the next chapter of story req.sid.
    // req.fileId is the Studio's MP3 version, for a recording that didn't arrive as MP3.
    case 'inboxAccept': return change_(function (lib) {
      const rec = recording_(lib, req.id);
      if (!req.fileId && rec.mime !== 'audio/mpeg') throw new Error('This recording must be made into an MP3 first');
      if (req.sid) story_(lib, req.sid);
      const file = DriveApp.getFileById(req.fileId || rec.fileId);
      const sid = req.sid || newStory_(lib);
      const s = lib.stories[sid];
      if (!req.sid) s.title = rec.title || 'A story from ' + rec.who;
      file.moveTo(storyFolder_(sid));
      s.chapters.push({ id: file.getId(), size: file.getSize(), secs: Math.round(Number(req.secs) || rec.secs) });
      s.updated = Date.now();
      if (req.fileId) trash_(rec.fileId);
      delete lib.inbox[req.id];
      return { sid: sid, title: s.title };
    });

    case 'inboxDelete': return change_(function (lib) {
      trash_(recording_(lib, req.id).fileId);
      delete lib.inbox[req.id];
      return { ok: true };
    });
  }
  throw new Error('Unknown action: ' + req.action);
}

function state_() {
  const lib = lib_();
  const stories = Object.keys(lib.stories).map(function (sid) {
    const s = lib.stories[sid];
    let cover = null;
    if (s.coverId) {
      try { cover = Utilities.base64Encode(DriveApp.getFileById(s.coverId).getBlob().getBytes()); } catch (err) {}
    }
    return { sid: sid, title: s.title, chapters: s.chapters, cover: cover, updated: s.updated || s.created };
  }).sort(function (a, b) { return (b.updated || 0) - (a.updated || 0); });
  const figures = Object.keys(lib.figures).map(function (uid) {
    const f = lib.figures[uid];
    return { uid: uid, name: f.name, storyId: f.storyId };
  }).sort(function (a, b) { return a.name.localeCompare(b.name); });
  const inbox = Object.keys(lib.inbox).map(function (id) {
    const r = lib.inbox[id];
    return { id: id, who: r.who, title: r.title, secs: r.secs, at: r.at, kids: !!r.kids };
  }).sort(function (a, b) { return b.at - a.at; });
  return { stories: stories, figures: figures, box: lib.box, firmware: lib.firmware || null, inbox: inbox,
    settings: lib.settings || null };
}

// Big files go to Drive in pieces ("resumable upload"), so phones on slow connections
// and long recordings don't hit size limits.
function uploadBegin_(req) {
  let name, mime, folderId, description;
  if (req.kind === 'firmware') {
    name = 'storybox-' + String(req.version || 'new').replace(/[^0-9.]/g, '') + '-' + Date.now() + '.bin';
    mime = 'application/octet-stream';
    folderId = sub_(root_(), 'firmware').getId();
    description = 'Story Box firmware';
  } else if (req.kind === 'family') {  // the Studio's MP3 version of a family recording
    name = 'family-' + Date.now() + '.mp3';
    mime = 'audio/mpeg';
    folderId = sub_(root_(), 'family').getId();
    description = 'Family recording';
  } else {
    const s = story_(lib_(), req.sid);
    const isCover = req.kind === 'cover';
    name = (isCover ? 'cover-' : 'chapter-') + Date.now() + (isCover ? '.jpg' : '.mp3');
    mime = isCover ? 'image/jpeg' : 'audio/mpeg';
    folderId = storyFolder_(req.sid).getId();
    description = s.title;
  }
  return { url: driveBegin_(name, mime, folderId, description, req.size), chunk: CHUNK };
}

function driveBegin_(name, mime, folderId, description, size) {
  const r = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': mime,
      'X-Upload-Content-Length': String(size)
    },
    payload: JSON.stringify({ name: name, parents: [folderId], description: description }),
    muteHttpExceptions: true
  });
  const h = r.getAllHeaders();
  const url = h.Location || h.location;
  if (r.getResponseCode() !== 200 || !url) throw new Error('Drive would not start the upload (' + r.getResponseCode() + ')');
  return url;
}

// Takes one piece and answers {done: false, next: where the next piece starts} or {done: true, fileId}.
// Safe to repeat: if an answer gets lost on a bad connection, the page just sends the piece again.
function uploadChunk_(req) {
  if (String(req.url).indexOf('https://www.googleapis.com/upload/drive/v3/') !== 0) throw new Error('Bad upload address');
  const bytes = Utilities.base64Decode(req.b64);
  const start = Number(req.start), total = Number(req.total);
  const r = driveSend_(req.url, start, total, bytes);
  if (r.fileId) return { done: true, fileId: r.fileId };
  return { done: false, next: r.next };
}

// Sends one piece to Drive. Returns {fileId} when the file is complete, else {next}.
function driveSend_(url, start, total, bytes) {
  let r = drivePut_(url, 'bytes ' + start + '-' + (start + bytes.length - 1) + '/' + total, bytes);
  let next = start + bytes.length;
  if ([200, 201, 308].indexOf(r.getResponseCode()) < 0) {
    // Drive didn't like that piece, perhaps because it already has it. Ask how far it got.
    r = drivePut_(url, 'bytes */' + total, '');
    next = 0;
  }
  const code = r.getResponseCode();
  if (code === 308) {
    const h = r.getAllHeaders();
    const m = /-(\d+)$/.exec(h.Range || h.range || '');
    if (m) next = Number(m[1]) + 1;
    return { next: Math.floor(next / CHUNK) * CHUNK };
  }
  if (code !== 200 && code !== 201) throw new Error('Upload failed (' + code + ')');
  return { fileId: JSON.parse(r.getContentText()).id };
}

function drivePut_(url, range, payload) {
  return UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/octet-stream',
    headers: { 'Content-Range': range },
    payload: payload,
    followRedirects: false,   // Drive answers 308 "keep going", which is not a real redirect
    muteHttpExceptions: true
  });
}

// ---------------------------------------------------------------- Family recordings and messages from the kids

// How many recordings wait in the Studio: from the box (kids) or from family.
function waiting_(lib, kids) {
  return Object.keys(lib.inbox).filter(function (id) { return !!lib.inbox[id].kids === kids; }).length;
}

function recording_(lib, id) {
  const rec = Object.prototype.hasOwnProperty.call(lib.inbox, id) && lib.inbox[id];
  if (!rec) throw new Error('Recording not found. It may already be in a story');
  return rec;
}

function line_(v, max) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, max); }

// Everything the family key can do. Nothing here tells the caller about stories, figures,
// other recordings, or even where the file is stored.
function family_(req) {
  if (req.action === 'familyHello') return { ok: true };
  if (req.action === 'familyBegin') return familyBegin_(req);
  if (req.action === 'familyChunk') return familyChunk_(req);
  return { error: 'not allowed' };
}

function familyBegin_(req) {
  const size = Number(req.size);
  const mime = String(req.mime || '').split(';')[0].toLowerCase();
  if (!(size > 0) || size % 1) throw new Error('bad request');
  if (size > FAMILY_MAX_SIZE) throw new Error('too big');
  if (!/^(audio|video)\/[a-z0-9.+-]+$/.test(mime)) throw new Error('not a sound file');
  if (waiting_(lib_(), false) >= FAMILY_MAX_WAITING) throw new Error('full');

  const today = new Date().toISOString().slice(0, 10);
  const count = String(P.getProperty('FAMILY_COUNT') || '').split(' ');  // "2026-12-25 7"
  const used = count[0] === today ? Number(count[1]) : 0;
  if (used >= FAMILY_MAX_PER_DAY) throw new Error('full');
  P.setProperty('FAMILY_COUNT', today + ' ' + (used + 1));

  const who = line_(req.who, 40) || 'Family', title = line_(req.title, 80);
  const url = driveBegin_('From ' + who + (title ? ' - ' + title : '') + ' ' + today, mime,
    sub_(root_(), 'family').getId(), 'Family recording', size);
  // The page gets only a ticket number. The real upload address stays here.
  const ticket = 'r' + Utilities.getUuid().replace(/-/g, '');
  saveTicket_(ticket, { url: url, size: size, mime: mime, who: who, title: title,
    secs: Math.max(0, Math.min(Math.round(Number(req.secs) || 0), 24 * 3600)) });
  return { ticket: ticket, chunk: CHUNK };
}

function saveTicket_(ticket, t) { CacheService.getScriptCache().put(ticket, JSON.stringify(t), 21600); }

// Takes one piece and answers {next: where the next piece starts} or {done: true}.
// Safe to repeat: if an answer gets lost on a bad connection, the page just sends the piece again.
function familyChunk_(req) {
  const ticket = String(req.ticket || '');
  const saved = /^r[0-9a-f]{32}$/.test(ticket) && CacheService.getScriptCache().get(ticket);
  if (!saved) throw new Error('expired');
  const t = JSON.parse(saved);
  if (t.done) return { done: true };

  if (!t.fileId) {
    const start = Number(req.start);
    const bytes = Utilities.base64Decode(String(req.b64 || ''));
    if (!(start >= 0) || start % CHUNK || bytes.length !== Math.min(CHUNK, t.size - start)) throw new Error('bad request');
    const r = driveSend_(t.url, start, t.size, bytes);
    if (!r.fileId) return { next: r.next };
    t.fileId = r.fileId;
    saveTicket_(ticket, t);
  }
  change_(function (lib) {
    lib.inbox[ticket] = { who: t.who, title: t.title, secs: t.secs, mime: t.mime, fileId: t.fileId, at: Date.now() };
  });
  t.done = true;
  saveTicket_(ticket, t);
  return { done: true };
}

// ---------------------------------------------------------------- Box actions

// What the box should have on its SD card. "v" changes whenever anything changes,
// so the box can skip the details when nothing is new.
function manifest_(lib) {
  const figures = [];
  Object.keys(lib.figures).sort().forEach(function (uid) {
    const f = lib.figures[uid];
    const s = f.storyId && lib.stories[f.storyId];
    if (!s || !s.chapters.length) return;
    const files = s.chapters.map(function (c, i) {
      return { n: (i < 9 ? '0' : '') + (i + 1) + '.mp3', id: c.id, s: c.size };
    });
    if (s.coverId) files.push({ n: 'cover.jpg', id: s.coverId, s: s.coverSize });
    figures.push({ uid: uid, title: s.title, files: files });
  });
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(figures));
  const v = digest.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  const out = { v: v, figures: figures, msg: true };  // msg: the box may send messages from the kids
  if (lib.firmware) out.fw = { v: lib.firmware.v, id: lib.firmware.id, s: lib.firmware.size, md5: lib.firmware.md5 };
  if (lib.settings) out.set = lib.settings;
  const server = P.getProperty('MOVE_SERVER'), key = P.getProperty('MOVE_KEY');
  if (key) out.next = { server: server || '', key: key };  // see SETUP.md, "Moving the box"
  return out;
}

function fileChunk_(lib, id, start, len) {
  // The box may only download files that belong to a story, or the current firmware.
  let allowed = !!(lib.firmware && lib.firmware.id === id);
  Object.keys(lib.stories).forEach(function (sid) {
    const s = lib.stories[sid];
    if (s.coverId === id) allowed = true;
    s.chapters.forEach(function (c) { if (c.id === id) allowed = true; });
  });
  if (!allowed) return 'ERR not a story file';
  len = Math.max(1, Math.min(len, 3 * 1024 * 1024));
  const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(id) + '?alt=media', {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), Range: 'bytes=' + start + '-' + (start + len - 1) },
    muteHttpExceptions: true
  });
  const code = r.getResponseCode();
  if (code === 416) return '';  // asked past the end of the file
  if (code !== 200 && code !== 206) return 'ERR drive ' + code;
  return Utilities.base64Encode(r.getContent());
}

// A message the kids recorded on the box, whole and in one go: a WAV sound of at most a minute.
// Safe to repeat: if the answer gets lost, the box sends it again, and it still shows up only once.
// The box takes "bad message" as: never send this one again.
function message_(req) {
  const id = String(req.id || ''), size = Number(req.size);
  if (!/^[0-9a-f]{8}$/.test(id) || !(size > 44) || size > MESSAGE_MAX_SIZE) return { error: 'bad message' };
  const known = function (lib) { return (lib.box.messages || []).indexOf(id) >= 0; };
  const now = lib_();
  if (known(now)) return { ok: true };
  if (waiting_(now, true) >= MESSAGES_MAX_WAITING) throw new Error('full');
  const bytes = Utilities.base64Decode(String(req.b64 || ''));
  if (bytes.length !== size) throw new Error('incomplete');
  if (String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, 0, 4)) !== 'RIFF') return { error: 'bad message' };
  const ago = Math.max(0, Math.min(Number(req.ago) || 0, 90 * 86400)) * 1000;  // it may have waited for Wi-Fi
  const at = Date.now() - ago;
  const name = 'From the kids ' + new Date(at).toISOString().slice(0, 16).replace('T', ' ').replace(':', '.') + ' UTC.wav';
  const file = sub_(root_(), 'messages').createFile(Utilities.newBlob(bytes, 'audio/wav', name));
  try {
    return change_(function (lib) {
      if (known(lib)) { trash_(file.getId()); return { ok: true }; }
      lib.box.messages = (lib.box.messages || []).concat(id).slice(-200);
      lib.inbox['m' + id] = { kids: true, who: 'The kids', title: '', secs: Math.max(0, Math.min(Math.round(Number(req.secs) || 0), 120)),
        mime: 'audio/wav', fileId: file.getId(), at: at };
      return { ok: true };
    });
  } catch (err) {
    trash_(file.getId());  // the box sends it again
    throw err;
  }
}

// The box checks in: battery, firmware version, and figures it has seen.
function report_(req) {
  return change_(function (lib) {
    const b = lib.box;
    b.lastSeen = Date.now();
    if (req.battery !== undefined) b.battery = Number(req.battery);
    if (req.fw) b.fw = String(req.fw).slice(0, 20);
    if (req.sensors) {  // light < 0 = no such sensor
      b.sensors = { light: Number(req.sensors.light), motion: !!req.sensors.motion, mic: !!req.sensors.mic,
        waiting: Number(req.sensors.waiting) || 0 };
    }
    if (req.sync) b.sync = String(req.sync).slice(0, 300);
    // "Update 2.5 didn't start/work": the box went back and won't install that version again.
    // ("Update 2.5 was undone" is different: the box tries that one again later.)
    const bad = /Update (\d+(?:\.\d+){1,2}) didn't/.exec(b.sync || '');
    if (bad) b.badFw = bad[1];
    (req.seen || []).slice(0, 50).forEach(function (uid) {
      try { b.seen[cleanUid_(uid)] = Date.now(); } catch (err) {}
    });
    return { ok: true };
  });
}

