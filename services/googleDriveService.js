const { randomUUID } = require("node:crypto");
const { Readable } = require("node:stream");
const { GoogleDriveConfigurationError, GoogleDriveAuthorizationError, refreshAccessToken, clearAccessTokenCache, getConfig } = require("./googleDriveAuth");

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3/files";
const folderLocks = new Map();

class GoogleDriveRequestError extends Error {
  constructor(operation, status) {
    super("Google Drive request failed.");
    this.name = "GoogleDriveRequestError";
    this.code = "GOOGLE_DRIVE_HTTP_ERROR";
    this.operation = operation;
    this.status = status;
  }
}

class GoogleDriveTransportError extends Error {
  constructor(operation, cause) {
    super("Google Drive request could not be completed.", { cause });
    this.name = "GoogleDriveTransportError";
    this.code = "GOOGLE_DRIVE_NETWORK_ERROR";
    this.operation = operation;
  }
}

function escapeQuery(value) { return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }

async function driveRequest(url, options = {}, operation = "drive-request") {
  const requestWithToken = async token => {
    try {
      return await fetch(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
    } catch (error) {
      throw new GoogleDriveTransportError(operation, error);
    }
  };

  let token;
  try { token = await refreshAccessToken(); } catch (error) {
    if (error instanceof GoogleDriveConfigurationError || error instanceof GoogleDriveAuthorizationError) throw error;
    throw new GoogleDriveAuthorizationError("Google Drive authorization is unavailable.", { cause: error, operation: "refresh-access-token" });
  }
  let response = await requestWithToken(token);
  if (response.status === 401) {
    clearAccessTokenCache();
    try { token = await refreshAccessToken({ force: true }); } catch (error) {
      if (error instanceof GoogleDriveConfigurationError || error instanceof GoogleDriveAuthorizationError) throw error;
      throw new GoogleDriveAuthorizationError("Google Drive authorization is unavailable.", { cause: error, operation: "refresh-access-token" });
    }
    response = await requestWithToken(token);
    if (response.status === 401) throw new GoogleDriveAuthorizationError("Google Drive authorization expired or was revoked.", { operation });
  }
  return response;
}

async function parseResponse(response, operation) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new GoogleDriveRequestError(operation, response.status);
  return payload;
}

async function findFolder(name, parentId) {
  const q = `name = '${escapeQuery(name)}' and mimeType = '${FOLDER_MIME}' and trashed = false and '${escapeQuery(parentId)}' in parents`;
  const response = await driveRequest(`${DRIVE_API}?q=${encodeURIComponent(q)}&pageSize=1&fields=files(id,name)`, { method: "GET" }, "find-folder");
  const payload = await parseResponse(response, "find-folder");
  return payload.files?.[0] || null;
}

async function createFolder(name, parentId) {
  const response = await driveRequest(`${DRIVE_API}?fields=id,name`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
  }, "create-folder");
  return parseResponse(response, "create-folder");
}

async function ensureFolder(name, parentId) {
  const lockKey = `${parentId}:${name}`;
  if (folderLocks.has(lockKey)) return folderLocks.get(lockKey);
  const pending = (async () => (await findFolder(name, parentId)) || createFolder(name, parentId))();
  folderLocks.set(lockKey, pending);
  try { return await pending; } finally { folderLocks.delete(lockKey); }
}

async function ensurePatientFolder(patientId) {
  getConfig();
  let rootId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID?.trim();
  if (!rootId) rootId = (await ensureFolder("Holistic Healthnook", "root")).id;
  const patientFiles = await ensureFolder("Patient Files", rootId);
  const patientFolder = await ensureFolder(String(patientId), patientFiles.id);
  return patientFolder.id;
}

async function ensureCategoryFolder(patientId, category) {
  const parentId = await ensurePatientFolder(patientId);
  const name = category === "profile-photo" ? "Profile Photo" : category === "other" ? "Other Files" : "Documents";
  return (await ensureFolder(name, parentId)).id;
}

async function uploadFile({ patientId, category, filename, mimeType, body }) {
  const parentId = await ensureCategoryFolder(patientId, category);
  const boundary = `hh-${randomUUID()}`;
  const metadata = Buffer.from(JSON.stringify({ name: filename, mimeType, parents: [parentId] }));
  const bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const multipart = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`), metadata,
    Buffer.from(`\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`), bodyBuffer,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const response = await driveRequest(`${UPLOAD_API}?uploadType=multipart&fields=id,name,mimeType,size,createdTime`, {
    method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}`, "content-length": String(multipart.length) }, body: multipart,
  }, "upload-file");
  return parseResponse(response, "upload-file");
}

async function getFile(fileId) {
  const response = await driveRequest(`${DRIVE_API}/${encodeURIComponent(fileId)}?alt=media`, { method: "GET" }, "get-file");
  if (!response.ok) throw new GoogleDriveRequestError("get-file", response.status);
  return { body: response.body ? Readable.fromWeb(response.body) : Buffer.from(await response.arrayBuffer()) };
}

async function deleteFile(fileId) {
  const response = await driveRequest(`${DRIVE_API}/${encodeURIComponent(fileId)}`, { method: "DELETE" }, "delete-file");
  if (!response.ok && response.status !== 404) throw new GoogleDriveRequestError("delete-file", response.status);
}

module.exports = { uploadFile, getFile, deleteFile, ensurePatientFolder, ensureCategoryFolder, GoogleDriveRequestError, GoogleDriveTransportError };
