"""Linux x86-64 Node.js releases and their bundled npm versions."""
from dataclasses import dataclass


@dataclass(frozen=True)
class NodeToolchain:
    node_version: str
    npm_version: str
    archive_sha256: str

    @property
    def dist(self) -> str:
        return f"node-v{self.node_version}-linux-x64"


DEFAULT = NodeToolchain("26.15.0", "11.21.3",
                        "8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6")
_LEGACY = NodeToolchain("24.22.2", "11.19.1",
                        "48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75")
_RELEASES = {release.node_version: release for release in (DEFAULT, _LEGACY)}


def recorded(node_version, npm_version) -> NodeToolchain:
    release = _RELEASES.get(node_version) if isinstance(node_version, str) else None
    if release is None or release.npm_version != npm_version:
        raise ValueError(f"Unknown installed Node.js/npm toolchain: {node_version!r}, {npm_version!r}")
    return release
