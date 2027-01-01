#!/usr/bin/env bash
set -euo pipefail

commit="${1:?commit is required}"
version="${2:?version is required}"

export HOME=/work/home
export XDG_CACHE_HOME=/work/cache
export ELECTRON_CACHE=/work/cache/electron
export ELECTRON_BUILDER_CACHE=/work/cache/electron-builder
export MTG_BUNDLED_CATALOG=/catalog
export MTG_INSTALLER_OUTPUT_DIR=/work/out
export MTG_INSTALLER_VERSION="$version"
export ARCHIVE_ARTIFACT_DESKTOP=/work/desktop

mkdir -p /work/home /work/cache/electron /work/cache/electron-builder /work/pnpm-store /work/out /work/desktop /out
git config --global --add safe.directory '*'

repo=/work/repo
rm -rf "$repo"
mkdir -p "$repo"
cd "$repo"
git init -q
git -c user.name=linux-build -c user.email=linux-build@localhost fetch -q /src "$commit"
git checkout -q FETCH_HEAD
git clean -fdxq

rm -rf /work/out
mkdir -p /work/out

pnpm install --frozen-lockfile --store-dir /work/pnpm-store
pnpm build

pnpm desktop:installer
artifact="/work/out/The-Infinite-Archive-${version}-linux-x64.AppImage"
cp "$artifact" /out/
