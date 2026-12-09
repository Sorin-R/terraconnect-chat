import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * AES-256-GCM for API keys at rest. The master key comes from ENCRYPTION_KEY (env, never the database).
 * Format: v1.<iv b64url>.<tag b64url>.<ciphertext b64url>
 */
export class SecretBox {
  private key: Buffer;
  constructor(secret: string) {
    // Accept any long random string; derive exactly 32 bytes.
    this.key = createHash("sha256").update(secret).digest();
  }

  seal(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ["v1", iv.toString("base64url"), tag.toString("base64url"), enc.toString("base64url")].join(".");
  }

  open(sealed: string): string {
    const [v, iv, tag, enc] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || !enc) throw new Error("bad sealed value");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(enc, "base64url")), decipher.final()]).toString("utf8");
  }
}
