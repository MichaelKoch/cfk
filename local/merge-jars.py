#!/usr/bin/env python3
"""merge-jars.py <out.jar> <in.jar>...: merge JARs into one (a CMF connector artifact must be a single JAR).

The first JAR that has a file wins; META-INF/services files are concatenated (so every factory stays registered);
signatures, Maven metadata and manifests are dropped (a fresh minimal manifest is written). Used by
local/minikube.sh deploy for the JDBC connector artifact (doc/artifacts.md#jdbc-postgres-tables).
"""
import sys
import zipfile

SKIP_SUFFIXES = (".SF", ".RSA", ".DSA", ".EC")


def main(out_path, in_paths):
    seen, services = set(), {}
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as out:
        for path in in_paths:
            with zipfile.ZipFile(path) as jar:
                for name in jar.namelist():
                    upper = name.upper()
                    if name.endswith("/") or upper == "META-INF/MANIFEST.MF" or upper.startswith("META-INF/MAVEN/"):
                        continue
                    if upper.startswith("META-INF/") and upper.endswith(SKIP_SUFFIXES):
                        continue
                    if name.startswith("META-INF/services/"):
                        services.setdefault(name, []).append(jar.read(name).decode("utf-8"))
                    elif name not in seen:
                        seen.add(name)
                        out.writestr(name, jar.read(name))
        for name, parts in services.items():
            out.writestr(name, "\n".join(p.strip() for p in parts) + "\n")
        out.writestr("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\n")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2:])
