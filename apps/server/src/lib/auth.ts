import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_DAYS = 30;
export const VISITOR_TOKEN_TTL_DAYS = 180;

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Site keys are public (they sit in the website's HTML); the allowed-domain list is what protects them. */
export function newSiteKey(): string {
  return `tc_${randomBytes(12).toString("base64url")}`;
}

export interface AgentClaims {
  sub: string;
  typ: "agent";
}

export interface VisitorClaims {
  sub: string; // visitor id
  site: string; // site id
  typ: "visitor";
}

export class TokenService {
  private key: Uint8Array;
  constructor(secret: string) {
    this.key = new TextEncoder().encode(secret);
  }

  signAgent(userId: string): Promise<string> {
    return new SignJWT({ typ: "agent" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(userId)
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
      .setIssuer("tc-chat")
      .sign(this.key);
  }

  signVisitor(visitorId: string, siteId: string): Promise<string> {
    return new SignJWT({ typ: "visitor", site: siteId })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(visitorId)
      .setIssuedAt()
      .setExpirationTime(`${VISITOR_TOKEN_TTL_DAYS}d`)
      .setIssuer("tc-chat")
      .sign(this.key);
  }

  async verifyAgent(token: string): Promise<AgentClaims> {
    const { payload } = await jwtVerify(token, this.key, { issuer: "tc-chat", algorithms: ["HS256"] });
    if (payload.typ !== "agent" || typeof payload.sub !== "string") throw new Error("wrong token type");
    return { sub: payload.sub, typ: "agent" };
  }

  async verifyVisitor(token: string): Promise<VisitorClaims> {
    const { payload } = await jwtVerify(token, this.key, { issuer: "tc-chat", algorithms: ["HS256"] });
    if (payload.typ !== "visitor" || typeof payload.sub !== "string" || typeof payload.site !== "string") {
      throw new Error("wrong token type");
    }
    return { sub: payload.sub, site: payload.site, typ: "visitor" };
  }
}
