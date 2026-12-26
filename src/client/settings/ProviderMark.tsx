import {
  siAlibabacloud,
  siAnthropic,
  siCloudflare,
  siDeepseek,
  siGithubcopilot,
  siGooglecloud,
  siGooglegemini,
  siHuggingface,
  siKimi,
  siMeta,
  siMinimax,
  siMistralai,
  siMoonshotai,
  siNvidia,
  siOllama,
  siOpenrouter,
  siVercel,
  siX,
  siXiaomi,
} from "simple-icons";
import type { SimpleIcon } from "simple-icons";

const PROVIDER_ICONS: Readonly<Record<string, SimpleIcon>> = {
  deepseek: siDeepseek,
  openrouter: siOpenrouter,
  anthropic: siAnthropic,
  google: siGooglegemini,
  "google-vertex": siGooglecloud,
  "github-copilot": siGithubcopilot,
  moonshotai: siMoonshotai,
  "moonshotai-cn": siMoonshotai,
  "kimi-coding": siKimi,
  minimax: siMinimax,
  "minimax-cn": siMinimax,
  "qwen-token-plan": siAlibabacloud,
  "qwen-token-plan-cn": siAlibabacloud,
  "qwen-token-plan-individual": siAlibabacloud,
  mistral: siMistralai,
  huggingface: siHuggingface,
  nvidia: siNvidia,
  "cloudflare-ai-gateway": siCloudflare,
  "cloudflare-workers-ai": siCloudflare,
  "vercel-ai-gateway": siVercel,
  meta: siMeta,
  xai: siX,
  xiaomi: siXiaomi,
  "xiaomi-token-plan-cn": siXiaomi,
  "xiaomi-token-plan-sgp": siXiaomi,
  "xiaomi-token-plan-ams": siXiaomi,
  ollama: siOllama,
};

const MONOGRAMS: Readonly<Record<string, string>> = {
  openai: "OA",
  "openai-codex": "OA",
  "amazon-bedrock": "AWS",
  azure: "AZ",
  zai: "Z",
  "zai-coding-cn": "Z",
  groq: "GQ",
  together: "TG",
  fireworks: "FW",
  cerebras: "CB",
  baseten: "BT",
  opencode: "OC",
  "opencode-go": "OC",
  "ant-ling": "AL",
  radius: "RD",
  typesafe: "TS",
};

function fallbackMonogram(providerId: string, name: string): string {
  const preset = MONOGRAMS[providerId];
  if (preset) return preset;
  const words = name.trim().split(/[\s\-_/]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
  }
  const clean = (words[0] ?? providerId).replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, "");
  return clean.slice(0, 2).toUpperCase() || "AI";
}

export function ProviderMark({ providerId, name, size = "md" }: {
  providerId: string;
  name: string;
  size?: "sm" | "md";
}) {
  const icon = PROVIDER_ICONS[providerId];
  return (
    <span className={`pi-provider-mark pi-provider-mark-${size}`} aria-hidden="true">
      {icon ? (
        <svg viewBox="0 0 24 24" fill="currentColor" width={size === "sm" ? 13 : 15} height={size === "sm" ? 13 : 15} aria-hidden="true">
          <path d={icon.path} />
        </svg>
      ) : (
        <span className="pi-provider-mark-text">{fallbackMonogram(providerId, name)}</span>
      )}
    </span>
  );
}
