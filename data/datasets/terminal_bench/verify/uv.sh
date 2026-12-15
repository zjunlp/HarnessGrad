#!/usr/bin/env bash
# Run only after the actor exits. Serve the pinned installer from local files.
set -e
export HG_TB_TOOLS
HG_TB_TOOLS=$(mktemp -d)
tar -xzf /hg-tb-tools.tar.gz -C "$HG_TB_TOOLS"
export PATH="$HG_TB_TOOLS/bin:$PATH"
export UV_PYTHON_INSTALL_DIR="$HG_TB_TOOLS/python"
export UV_PYTHON_DOWNLOADS=never
export UV_HTTP_TIMEOUT=180
export UV_HTTP_RETRIES=4
uv --version | grep -q '^uv 0\.9\.5'
curl() {
    if [[ $# == 2 && $1 == -LsSf && $2 == https://astral.sh/uv/0.9.5/install.sh ]]; then
        # The upstream script pipes the installer to sh and sources this file.
        echo 'mkdir -p "$HOME/.local/bin" && printf "%s\n" '\''export PATH="$HG_TB_TOOLS/bin:$PATH"'\'' > "$HOME/.local/bin/env"'
    else
        command curl "$@"
    fi
}
set +e
source /tests/test.sh
