"""Read-only checks for the CLI that will edit the Harness, before spending H0."""
from __future__ import annotations

import json
import os
import shlex
import shutil
from pathlib import Path

from harnessgrad.env_file import read_env_file, reviewed_environment_only
from harnessgrad.improvers import resolver


def _refuse(code, detail):
    # Never send registry contents, CLI output, paths or credential values to the client.
    return 400, {"error": code, "detail": detail}


def _store(path):
    return path.is_file() and os.access(path, os.R_OK) and path.stat().st_size > 0


def _codex_credentials(env):
    # Match the source copied by methods/cli_improver.py. A local provider can
    # intentionally have no key. An explicit env_key must be available to it.
    import tomllib

    home = Path(env.get("HG_CODEX_HOME_SOURCE") or Path.home() / ".codex")
    config = home / "config.toml"
    if config.is_file():
        with config.open("rb") as stream:
            settings = tomllib.load(stream)
        provider = settings.get("model_providers", {}).get(settings.get("model_provider"), {})
        if provider.get("env_key"):
            return bool(env.get(provider["env_key"], "").strip())
        if provider.get("base_url") and not provider.get("requires_openai_auth"):
            return True
    return _store(home / "auth.json") or bool(env.get("OPENAI_API_KEY", "").strip())


def cli_models(row):
    """Read local suggestions only, scoped to the chosen CLI. Never load auth.json."""
    names = []

    def add(value):
        if (isinstance(value, str) and 0 < len(value) <= 256 and value.isprintable()
                and not any(c.isspace() for c in value) and value not in names):
            names.append(value)

    add(row.get("model"))
    if row["name"] != "codex":
        return names
    import tomllib

    home = Path(os.environ.get("HG_CODEX_HOME_SOURCE") or Path.home() / ".codex")
    try:
        path = home / "config.toml"
        if path.is_file():
            with path.open("rb") as stream:
                settings = tomllib.load(stream)
            add(settings.get("model"))
            if settings.get("model_provider", "openai") != "openai":
                return names
        cache = home / "models_cache.json"
        if cache.is_file() and cache.stat().st_size <= 4 * 1024 * 1024:
            for item in json.loads(cache.read_bytes())["models"]:
                if isinstance(item, dict) and item.get("visibility", "list") == "list":
                    add(item.get("slug"))
                    if len(names) >= 256:
                        break
    except (KeyError, ValueError, TypeError, RecursionError, OSError):
        pass
    return names


def check(chosen, model, driver, *, override=False):
    """Same check on preview and POST. Never execute the CLI or contact a provider."""
    try:
        defaults = {} if reviewed_environment_only() else read_env_file(driver.parent / ".env")
        env = {**defaults, **os.environ}
        registry = env.get("HG_IMPROVER_CONFIG")
        config = resolver.load_config(driver.parent / Path(registry).expanduser()
                                      if registry else resolver.DEFAULT_CONFIG)
        entry = config["improvers"][chosen]
        if resolver.forbidden_reason(config, model or entry.get("model", "")):
            return _refuse("editor-model-forbidden", "Choose a model permitted by the improver registry.")
        binding = resolver.declared_editor_binding(chosen, model_override=model, config=config,
                                                   environment=env, fingerprint=False)
        if not binding["ok"]:
            if chosen == "dsh":
                return _refuse("editor-dsh-unavailable",
                               "Check the built DSH CLI, HG_DSH_ROOT, HG_DSH_NODE and HG_IMPROVER_DSH_HOME.")
            return _refuse("editor-cli-unavailable", "Install the selected CLI or check its executable path.")
        if env.get("HG_IMPROVER"):
            command = shlex.split(env["HG_IMPROVER"])
            found = shutil.which(command[0], path=env.get("PATH")) if len(command) == 1 else None
            if not found or Path(found).resolve() != Path(binding["path"]).resolve():
                return _refuse("editor-conflict", "HG_IMPROVER conflicts with the selected CLI.")
        if override:
            # The run supplies its own provider and credentials. Still require
            # the selected CLI, including DSH's installed, prepared profile.
            if (binding["argv_style"] != chosen or
                    (chosen == "dsh" and (not binding["profile"] or not binding["home"]))):
                return _refuse("editor-config-invalid", "Check the selected CLI profile.")
            return None
        key = binding["api_key_env"]
        if binding["argv_style"] == "dsh":
            if not all(binding[field].strip() for field in ("model", "profile", "provider")):
                return _refuse("editor-config-invalid", "Check the DSH model, profile and provider.")
            if binding["home"] and _store(Path(binding["home"]) / ".credentials.yaml"):
                return None
        if key and not env.get(key, "").strip():
            return _refuse("editor-key-missing", "Configure the API key declared by the selected CLI.")
        if chosen == "codex" and not key and not _codex_credentials(env):
            return _refuse("editor-codex-login", "Configure Codex login or its provider credentials.")
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, AttributeError):
        return _refuse("editor-config-invalid", "Check the improver registry and CLI configuration.")
    return None
