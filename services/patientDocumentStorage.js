const {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} = require("@aws-sdk/client-s3");

class StorageConfigurationError extends Error {
  constructor() {
    super("Private patient document storage is not configured.");
    this.name = "StorageConfigurationError";
  }
}

let client;

function getStorageConfig() {
  const bucket = process.env.PATIENT_DOCUMENTS_S3_BUCKET?.trim();
  const region = process.env.AWS_REGION?.trim();
  if (!bucket || !region) throw new StorageConfigurationError();
  return { bucket, region };
}

function getClient(region) {
  if (!client) client = new S3Client({ region });
  return client;
}

async function putPrivateDocument({ key, body, mimeType }) {
  const { bucket, region } = getStorageConfig();
  await getClient(region).send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentLength: body.length,
    ContentType: mimeType,
    ServerSideEncryption: "AES256",
  }));
}

async function getPrivateDocument(key) {
  const { bucket, region } = getStorageConfig();
  const result = await getClient(region).send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const chunks = [];
  for await (const chunk of result.Body) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function deletePrivateDocument(key) {
  const { bucket, region } = getStorageConfig();
  await getClient(region).send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

module.exports = {
  StorageConfigurationError,
  putPrivateDocument,
  getPrivateDocument,
  deletePrivateDocument,
};
