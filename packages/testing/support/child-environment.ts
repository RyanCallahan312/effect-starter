import { Result, Schema } from "effect";

const safeHost = Schema.is(
  Schema.Literals(["127.0.0.1", "localhost", "[::1]"])
);

const parseUrl = Schema.decodeUnknownResult(Schema.URLFromString);

const supplied = (value: string | undefined) => {
  if (value === undefined || !value.trim()) {
    throw new Error("Supply complete local cloud fixture settings");
  }

  return value;
};

const local = (value: string | undefined) => {
  const url = supplied(value);
  const parsed = parseUrl(url);

  if (Result.isFailure(parsed) || !safeHost(parsed.success.hostname)) {
    throw new Error(
      "Tests only accept loopback database and object storage endpoints"
    );
  }

  return url;
};

/** Playwright has no Effect runtime. Forward only process launch paths and opt-in
 * loopback fixture values to its child server. Never forward ambient cloud keys. */
export const browserChildEnvironment = (
  scope: string,
  env: Readonly<Record<string, string | undefined>> = process.env
) => {
  const preserved = {
    PATH: env["PATH"] ?? env["Path"],
    SystemRoot: env["SystemRoot"] ?? env["SYSTEMROOT"],
    PATHEXT: env["PATHEXT"],
  };

  if (env["LOCAL_CLOUD"] !== "1") {
    return preserved;
  }

  return {
    ...preserved,
    DATABASE_URL: local(env["DATABASE_URL"]),
    S3_ENDPOINT: local(env["S3_ENDPOINT"]),
    S3_BUCKET: supplied(env["S3_BUCKET"]),
    S3_ACCESS_KEY_ID: supplied(env["S3_ACCESS_KEY_ID"]),
    S3_SECRET_ACCESS_KEY: supplied(env["S3_SECRET_ACCESS_KEY"]),
    S3_REGION: env["S3_REGION"] ?? "auto",
    STORAGE_SCOPE: scope,
  };
};
