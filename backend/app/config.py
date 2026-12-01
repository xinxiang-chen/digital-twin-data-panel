from functools import lru_cache
from typing import Literal, Self

from pydantic import SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

# Tokens that are fine on a laptop but must never guard a public deployment.
WEAK_TOKENS = {"dev", "test", "changeme", "secret", "token", "password"}
MIN_PRODUCTION_TOKEN_LENGTH = 32


class Settings(BaseSettings):
    """Read from environment variables, falling back to backend/.env.

    See .env.example for every variable and what to set in production.
    """

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # "production" turns on the startup checks below.
    app_env: Literal["development", "production"] = "development"

    database_url: str
    project_id: str = "demo"
    api_token: str

    # Live simulator worker (app/simulator/worker.py).
    sim_enabled: bool = True  # SIM_ENABLED=false to turn it off (tests, debugging)
    sim_interval_s: int = 60  # how often to top up new samples
    sim_max_catch_up_days: int = 7  # cap on history regenerated after long downtime

    # Chat agent (app/agent). Off (POST /agent/chat answers 503) without a key.
    openai_api_key: SecretStr | None = None
    agent_model: str = "gpt-6-luna"
    # Reasoning effort for reasoning models; empty to omit (non-reasoning models).
    agent_reasoning_effort: str = "low"
    # Model calls per question; the last one is made without tools.
    agent_max_tool_rounds: int = 5
    agent_max_input_chars: int = 500  # longest user message accepted
    agent_max_output_tokens: int = 2000  # per model call, reasoning tokens included
    agent_history_turns: int = 20  # question/answer pairs remembered per session
    # Sessions kept in memory; the least recently used are dropped beyond this.
    agent_max_sessions: int = 1000
    agent_timeout_s: float = 45  # whole question, all rounds included
    # Usage limits (app/agent/limits.py); 0 turns a limit off.
    agent_daily_limit: int = 300  # questions per day, whole site (building time)
    agent_ip_hourly_limit: int = 20  # questions per client per rolling hour
    agent_session_max_turns: int = 20  # questions per conversation

    @property
    def agent_enabled(self) -> bool:
        key = self.openai_api_key
        return key is not None and bool(key.get_secret_value().strip())

    @model_validator(mode="after")
    def check_production(self) -> Self:
        """Fail fast at startup rather than serve the demo with a guessable token."""
        if self.app_env != "production":
            return self
        token = self.api_token.strip()
        if token.lower() in WEAK_TOKENS or len(token) < MIN_PRODUCTION_TOKEN_LENGTH:
            raise ValueError(
                f"APP_ENV=production needs an API_TOKEN of at least "
                f"{MIN_PRODUCTION_TOKEN_LENGTH} random characters "
                "(generate one with: openssl rand -hex 32)"
            )
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
