import { DEFAULT_CONFIG } from "./catalog.mjs";

export { DEFAULT_CONFIG };

function usableConfig(config) {
  return (
    config?.version === DEFAULT_CONFIG.version &&
    Number.isInteger(config.reviewSeconds) &&
    config.reviewSeconds >= 1 && config.reviewSeconds <= 60 &&
    Array.isArray(config.exercises) && config.exercises.length >= 2 &&
    config.exercises.every((exercise) =>
      exercise &&
      ["name", "desc", "cat"].every((key) => typeof exercise[key] === "string" && exercise[key].trim()) &&
      ["pts", "kcal"].every((key) => Number.isFinite(exercise[key]) && exercise[key] >= 0)
    )
  );
}

// 정적 호스팅과 연결 지연 시에도 같은 기본 규칙으로 게임을 시작할 수 있다.
export async function loadGameConfig() {
  if (location.hostname.endsWith(".github.io")) return DEFAULT_CONFIG;
  try {
    const response = await fetch("/api/game-config", {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(3500),
    });
    if (response.ok) {
      const config = await response.json();
      if (usableConfig(config)) return config;
    }
  } catch {
    // 오프라인이거나 설정 API를 제공하지 않는 로컬 서버다.
  }
  return DEFAULT_CONFIG;
}
