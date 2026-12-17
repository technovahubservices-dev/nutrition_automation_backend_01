const { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } = require("@aws-sdk/client-s3");
const googleDrive = require("./googleDriveService");
const { GoogleDriveConfigurationError, GoogleDriveAuthorizationError, GoogleDriveAccountMismatchError, connectionStatus } = require("./googleDriveAuth");

class StorageConfigurationError extends Error {
  constructor(message = "Private patient document storage is not configured.") { super(message); this.name = "StorageConfigurationError"; }
}

let s3Client;
function s3Config() {
  const bucket = process.env.PATIENT_DOCUMENTS_S3_BUCKET?.trim();
  const region = process.env.AWS_REGION?.trim();
  if (!bucket || !region) throw new StorageConfigurationError("Legacy S3 storage is not configured.");
  return { bucket, region };
}
function getS3Client(region) { if (!s3Client) s3Client = new S3Client({ region }); return s3Client; }
async function getS3(key) {
  const { bucket, region } = s3Config();
  const result = await getS3Client(region).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const chunks = []; for await (const chunk of result.Body) chunks.push(Buffer.from(chunk));
  return { body: Buffer.concat(chunks) };
}
async function deleteS3(key) { const { bucket, region } = s3Config(); await getS3Client(region).send(new DeleteObjectCommand({ Bucket: bucket, Key: key })); }
async function putS3({ key, body, mimeType }) {
  const { bucket, region } = s3Config();
  await getS3Client(region).send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: body.length, ContentType: mimeType, ServerSideEncryption: "AES256" }));
  return { id: key };
}
function providerFor(document) {
  if (document?.storageProvider === "google-drive" || document?.driveFileId) return "google-drive";
  if (document?.storageProvider === "s3" || document?.storageProvider === "legacy-s3" || document?.storageKey) return "s3";
  throw new StorageConfigurationError("Patient file has no valid storage provider.");
}
async function getPrivateDocument(document) { return providerFor(document) === "google-drive" ? googleDrive.getFile(document.driveFileId) : getS3(document.storageKey); }
async function deletePrivateDocument(document) { return providerFor(document) === "google-drive" ? googleDrive.deleteFile(document.driveFileId) : deleteS3(document.storageKey); }
async function putPrivateDocument({ patientId, category = "document", filename, mimeType, body }) { return googleDrive.uploadFile({ patientId, category, filename, mimeType, body }); }

module.exports = { provider: "google-drive", providerFor, putPrivateDocument, getPrivateDocument, deletePrivateDocument, putS3, ensurePatientFolder: googleDrive.ensurePatientFolder, connectionStatus, StorageConfigurationError, GoogleDriveConfigurationError, GoogleDriveAuthorizationError, GoogleDriveAccountMismatchError, GoogleDriveRequestError: googleDrive.GoogleDriveRequestError, GoogleDriveTransportError: googleDrive.GoogleDriveTransportError };
