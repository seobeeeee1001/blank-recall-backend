import { dbOne } from "./db/client";
import { getLlmMockTarget } from "./analysis/loadTestTransport";

export type ReadinessResult =
  | { ok: true }
  | { ok: false; error: Error };

type DatabaseProbe = { one(sql: string, params?: readonly unknown[]): Promise<unknown> };

const BASE_REQUIRED_CONFIG = [
  "APP_URL",
  "AUTH_SESSION_SECRET",
  "ANALYSIS_PROVIDER",
] as const;

function requiredConfig(env: NodeJS.ProcessEnv): string[] {
  const names: string[] = [...BASE_REQUIRED_CONFIG];
  // 운영은 RDS(SCRUM-324). DATABASE_URL이 없으면 앱이 pglite 파일로 조용히 떠서
  // 데이터가 컨테이너 안에 갇힌다 — readiness에서 잡는다.
  if (env.NODE_ENV === "production") names.push("DATABASE_URL");
  const provider = env.ANALYSIS_PROVIDER?.trim();
  if (provider === "openai") {
    names.push("OPENAI_API_KEY");
  } else if (provider === "groq") {
    names.push("GROQ_API_KEY");
  } else if (provider === "litellm" && !getLlmMockTarget(env)) {
    // 운영은 compose가 http://litellm:4000 으로 고정 주입한다(SCRUM-521). 모의 프록시(SCRUM-520)는 주소를 따로 받는다.
    names.push("LITELLM_BASE_URL");
  } else if (provider === "anthropic") {
    names.push("ANTHROPIC_API_KEY");
  }
  return names;
}

/**
 * LiteLLM 프록시 인증 키. 앱 전용 키(`LITELLM_API_KEY`)가 없으면 프록시의
 * master key(`LITELLM_MASTER_KEY`)를 그대로 쓴다 — 운영 SSM에는 후자 하나만 등록한다.
 * 둘 다 없으면 프록시가 401을 돌려 분석이 전부 실패하므로 readiness에서 잡는다.
 */
function missingLitellmKey(env: NodeJS.ProcessEnv): string[] {
  if (env.ANALYSIS_PROVIDER?.trim() !== "litellm" || getLlmMockTarget(env)) return [];
  if (env.LITELLM_API_KEY?.trim() || env.LITELLM_MASTER_KEY?.trim()) return [];
  return ["LITELLM_API_KEY (or LITELLM_MASTER_KEY)"];
}

export async function checkReadiness(
  options: {
    env?: NodeJS.ProcessEnv;
    database?: DatabaseProbe;
  } = {},
): Promise<ReadinessResult> {
  try {
    const env = options.env ?? process.env;
    getLlmMockTarget(env); // Invalid opt-in must fail readiness, including production use.
    const missing = [
      ...requiredConfig(env).filter((name) => !env[name]?.trim()),
      ...missingLitellmKey(env),
    ];
    if (missing.length > 0) {
      throw new Error(`Required runtime configuration is missing: ${missing.join(", ")}`);
    }
    if (options.database) {
      await options.database.one("SELECT 1");
    } else {
      await dbOne("SELECT 1");
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}
