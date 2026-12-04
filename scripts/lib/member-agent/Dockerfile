# Vanilla member-agent image for the docs/architecture.md §11 onboarding eval
# (Stage 5). NO Robot Money tooling is baked in here: no `rmpc` binary, no
# @robotmoney/contract source, no onboarding knowledge of any kind. Only a
# generic OpenCode agent CLI plus the bare shell tools (curl/tar/git/jq) any of
# those would need to install `rmpc` and talk HTTP for itself — exactly what a
# real prospective member's own machine would have BEFORE following our docs.
# Everything Robot-Money-specific — installing the swarm-onboarding skill,
# installing rmpc, generating keys, building + signing the canonical application
# payload, submitting it over the REST API — is something the agent inside the
# container must work out at runtime from the injected canonical prompt
# (contract's ONBOARDING_PROMPT text, with the skill URL pointed locally by
# scripts/lib/onboarding-eval.ts) plus the swarm-onboarding skill it
# installs (D21 — the MCP transport is retired; the agent uses plain HTTP). A
# failure to figure any of this out is a valid (red) eval result about our
# instructions, not a bug in this image.
#
# Pinned opencode release + checksum, independently verified against the
# upstream release asset.
ARG OPENCODE_VERSION=1.18.1
ARG OPENCODE_LINUX_X64_SHA256=9ecce27cf529ade5f177fab478b4876b5c31d9ddc8216b994816acf192159511
# Pinned Bun runtime + checksum (issue #361 Phase 2). Bun is a GENERIC
# JavaScript runtime, in the same "bare tools any agent's machine would have"
# class as curl/git/jq above — it carries no Robot Money knowledge. It exists
# here because a SITTING swarm member's container runs the member's own
# deterministic session client (scripts/agent/member-session-client.ts,
# bundled into one sanitized artifact and mounted read-only at launch by the
# member's owner — exactly like an operator installing the published starter
# client on their own machine). The onboarding EVAL's vanilla-ness is unchanged: the
# eval still injects only the canonical prompt, and nothing Robot-Money-
# specific is baked in.
ARG BUN_VERSION=1.4.4
ARG BUN_LINUX_X64_SHA256=bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c

FROM ubuntu:24.04

RUN apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates curl tar git jq bash unzip \
    && rm -rf /var/lib/apt/lists/*

ARG OPENCODE_VERSION
ARG OPENCODE_LINUX_X64_SHA256
RUN curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/opencode.tar.gz \
      "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64.tar.gz" \
    && echo "${OPENCODE_LINUX_X64_SHA256}  /tmp/opencode.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin \
    && rm /tmp/opencode.tar.gz

ARG BUN_VERSION
ARG BUN_LINUX_X64_SHA256
RUN curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 -o /tmp/bun.zip \
      "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
    && echo "${BUN_LINUX_X64_SHA256}  /tmp/bun.zip" | sha256sum -c - \
    && unzip -j -q /tmp/bun.zip -d /usr/local/bin bun-linux-x64/bun \
    && chmod 755 /usr/local/bin/bun \
    && rm /tmp/bun.zip

# rmpc is installed by the AGENT itself at runtime (the "toolchain" step of
# docs/architecture.md §11.2) via GitHub Releases egress — never by this image.
# A writable dir on PATH so the agent's own `curl | tar -C ... ` install lands
# somewhere it can execute rmpc from without root.
#
# HOME must agree with that dir. The container runs as root, so without this
# `~` is /root while PATH advertises /home/agent/.local/bin — and the repo-owned
# swarm-onboarding skill's own copy-paste install line,
# `install -m 755 rmpc ~/.local/bin/rmpc`, then puts the binary somewhere PATH
# does not look. Observed live: the agent ran exactly that line, got
# `rmpc: command not found`, and had to spend turns rediscovering where its own
# install went. That friction is this image's, not our documentation's, and the
# eval is only allowed to report on the latter.
ENV HOME="/home/agent"
RUN mkdir -p /home/agent/.local/bin \
    && git config --global user.email "member-agent@robotmoney.invalid" \
    && git config --global user.name "member-agent" \
    && git init -q /home/agent
ENV PATH="/home/agent/.local/bin:${PATH}"

# Issue 1814: OpenCode's own plugin dependency, baked in. On every start
# OpenCode 1.18.1 forks a "background dependency install" of
# @opencode-ai/plugin into ~/.config/opencode (config/config.ts, lines 437 to
# 454). It runs npm's Arborist in-process (core/src/npm.ts, lines 80 to 108),
# on the same JavaScript thread that reads the model stream. On a fresh HOME
# that install (about 120 MB of downloads) held each member's model stream for
# 3 to 4 minutes, past the 120 s member limit. The install is skipped when
# node_modules exists and package-lock.json lists every declared dependency
# under packages[""] (npm.ts, lines 147 to 183). This step produces exactly
# those files, with OpenCode's own options (savePrefix "", ignoreScripts, a
# prod dependency) and the .gitignore OpenCode writes there (config.ts,
# ensureGitignore), pinned to the OpenCode version above.
#
# It lives under HOME on purpose: that is the only config directory OpenCode
# installs into here. The member HOME is a named volume that
# ensureMemberVolume (scripts/agent/member-agent.ts) creates EMPTY, and Docker
# copies the image's /home/agent into an empty named volume on its first
# mount, so a new member gets these files. A volume that already ran
# OpenCode once already holds a finished install.
ARG NPM_VERSION=10.9.2
RUN mkdir -p /home/agent/.config/opencode \
    && cd /home/agent/.config/opencode \
    && printf 'node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore' > .gitignore \
    && bun x --bun "npm@${NPM_VERSION}" install --save-prefix= --ignore-scripts --save-prod \
         --no-audit --no-fund --no-update-notifier --loglevel=error "@opencode-ai/plugin@${OPENCODE_VERSION}" \
    && jq -e --arg v "${OPENCODE_VERSION}" '.packages[""].dependencies["@opencode-ai/plugin"] == $v' package-lock.json \
    && test -d node_modules/@opencode-ai/plugin \
    && rm -rf /home/agent/.npm /home/agent/.bun /home/agent/.cache
WORKDIR /home/agent

ENTRYPOINT ["opencode"]
