// In-memory stand-in for the S3 client used by the media tests. No network
// calls and no disk writes.

function notFound() {
  const error = new Error("NoSuchKey");
  error.name = "NoSuchKey";
  error.$metadata = { httpStatusCode: 404 };
  return error;
}

function parseRange(header, total) {
  const match = /^bytes=(\d+)-(\d*)$/.exec(String(header || ""));
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === "" ? total - 1 : Math.min(Number(match[2]), total - 1);
  if (start > end || start >= total) return null;
  return { start, end };
}

export function createFakeS3(options = {}) {
  const objects = new Map();
  const requests = [];

  async function send(command) {
    const name = command.constructor.name;
    const input = command.input || {};
    requests.push({ name, input });

    if (name === "PutObjectCommand") {
      if (options.failPut) throw new Error("fake S3 put failure");
      objects.set(input.Key, Buffer.from(input.Body));
      return { ETag: '"fake-etag"' };
    }

    if (name === "GetObjectCommand") {
      if (options.failGet) throw new Error("fake S3 get failure");
      const data = objects.get(input.Key);
      if (!data) throw notFound();
      if (input.Range) {
        const range = parseRange(input.Range, data.length);
        if (!range) {
          const error = new Error("InvalidRange");
          error.name = "InvalidRange";
          error.$metadata = { httpStatusCode: 416 };
          throw error;
        }
        const body = data.subarray(range.start, range.end + 1);
        return {
          Body: { transformToByteArray: async () => new Uint8Array(body) },
          ContentLength: body.length,
          ContentRange: `bytes ${range.start}-${range.end}/${data.length}`,
        };
      }
      return {
        Body: { transformToByteArray: async () => new Uint8Array(data) },
        ContentLength: data.length,
      };
    }

    if (name === "DeleteObjectCommand") {
      if (options.failDelete) throw new Error("fake S3 delete failure");
      objects.delete(input.Key);
      return {};
    }

    throw new Error(`fake S3 does not support ${name}`);
  }

  return { objects, requests, send };
}
