import { createHash, randomUUID } from "node:crypto";
import { access, glob, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { replaceFile } from "./atomic-file.js";
import { SCRYFALL_USER_AGENT } from "./scryfall-client.js";

export type PrintingImageSize = "small" | "normal";

export interface PrintingImageCacheRequest {
  printingId: string;
  faceIndex: number;
  size: PrintingImageSize;
  sourceUri: string;
}

export interface SetSymbolCacheRequest {
  setCode: string;
}

export interface CachedPrintingImage extends PrintingImageCacheRequest {
  contentType: "image/jpeg" | "image/png" | "image/webp" | "image/avif";
  sha256: string;
  byteLength: number;
  fetchedAt: string;
  bytes: Uint8Array;
}

export interface CachedSetSymbol extends SetSymbolCacheRequest {
  sourceUri: string;
  contentType: "image/svg+xml";
  sha256: string;
  byteLength: number;
  fetchedAt: string;
  bytes: Uint8Array;
}

interface CacheManifest extends Omit<CachedPrintingImage, "bytes"> {
  formatVersion: 1;
}

interface SetSymbolManifest extends Omit<CachedSetSymbol, "bytes"> {
  formatVersion: 1;
}

type FetchLike = typeof fetch;

const MAX_IMAGE_BYTES: Record<PrintingImageSize, number> = {
  small: 4 * 1024 * 1024,
  normal: 16 * 1024 * 1024,
};
export const MAX_SET_SYMBOL_BYTES = 256 * 1024;
const RASTER_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);
const SVG_TYPES: ReadonlySet<string> = new Set(["image/svg+xml"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SET_SYMBOL_CODE = /^[a-z0-9]{1,32}$/i;

// Scryfall set icon keys, from its set records.
const SET_SYMBOL_ICON_ALIASES = Object.fromEntries(
  `
10e: p10e t10e
2x2: t2x2
2xm: t2xm
30a: t30a
3ed: fbb
40k: t40k
4ed: 4bb
5dn: p5dn
8ed: p8ed
9ed: p9ed
a25: ta25
acr: aacr macr tacr
aer: paer taer
afc: oafc tafc
afr: aafr mafr oafr pafr tafr
akh: pakh takh
ala: pala tala
apc: papc
arb: parb tarb
arc: oarc
archie: j20 p22 p23 pj21
avr: pavr phel tavr
bbd: pbbd tbbd
bfz: pbfz pss1 tbfz
big: pbig tbig
blb: ablb pblb tblb
blc: tblc
bng: pbng tbng tbth thp2
bok: pbok
bot: tbot
brc: tbrc
bro: abro fbro mbro pbro ptbro sbro tbro
c13: oc13
c14: oc14 tc14
c15: oc15 tc15
c16: oc16 tc16
c17: oc17 tc17
c18: oc18 tc18
c19: oc19 tc19
c20: oc20 tc20
c21: oc21 tc21
chk: pchk
chr: bchr
clb: aclb mclb oclb pclb tclb
clu: fclu
cm1: ocm1
cm2: tcm2
cma: tcma
cmd: ocmd pcmd
cmm: acmm tcmm
cmr: pcmr tcmr
cn2: tcn2
cns: pcns tcns
con: pcon tcon
csp: cst pcsp
dci: f01 f02 f03 f04 f05 f06 f07 f08 f09 f10 g00 g01 g02 g03 g04 g05 g06 g07 g08 g09 g10 g11 mpr p03 p04 p05 p06 p2hg phop pjas pjjt pjse pr2 psus
dd1: evg tdd1 tevg
dd2: jvc tdd2 tjvc
ddc: dvd tddc tdvd
ddd: gvl tddd tgvl
dde: tdde
ddf: tddf
ddg: tddg
ddh: tddh
ddi: tddi
ddj: tddj
ddk: tddk
ddl: tddl
ddm: tddm
dds: tdds
ddt: tddt
ddu: tddu
default: fnm g99 jgp jp1 l12 l13 l14 l15 l16 l17 p07 p08 p09 p10 p11 p15a pcmp plgm pred ps14 ps16 ps17 psdc pssc ptc pwor pwos rqs wc00 wc01 wc02 wc03 wc04 wc97 wc98 wc99
dft: adft pdft tdft
dgm: pdgm tdgm
dis: pdis
dka: pdka tdka
dmc: tdmc
dmr: tdmr
dmu: admu fdmu mdmu pdmu ptdmu tdmu
dom: pdom tdom
dpa: pdp10
drc: tdrc
dsc: tdsc
dsk: adsk pdsk tdsk
dst: pdst
dtk: pdtk ptkdf tdtk
e01: oe01 te01
ecc: tecc
ecl: aecl pecl tecl
eld: peld teld
ema: tema
emn: pemn temn
eoc: teoc
eoe: aeoe peoe teoe
eve: peve teve
exo: pexo
fdc: tfdc
fdn: afdn ffdn pfdn tfdn
fic: afic tfic
fin: afin pfin rfin tfin wfin
fra: afra pfra tfra
frc: tfrc
frf: pfrf tfrf ugin
fut: pfut
gn2: tgn2
gn3: tgn3
gpt: pgpt
grn: gk1 pgrn prwk tgk1 tgrn
gtc: pgtc tgtc
ha1: ha2 ha3 ha4 ha5 ha6 ha7
hob: ahob thob
hoc: ahoc
hop: ohop
hou: phou thou
iko: piko tiko
ima: tima
inr: ainr tinr
inv: pinv
isd: pisd tisd
j22: fj22
j25: fj25
jmp: ajmp fjmp
jou: pjou tdag thp3 tjou
jud: pjud
khc: tkhc
khm: akhm mkhm pkhm skhm tkhm
kld: pkld tkld
ktk: pktk tktk
lcc: tlcc
lci: alci plci slci tlci
lgn: plgn
lrw: plrw tlrw
ltc: altc tltc
ltr: altr fltr mltr pltr tltr
m10: pm10 tm10
m11: pm11 tm11
m12: pm12 tm12
m13: pdp13 pm13 tm13
m14: pdp14 pm14 tm14
m15: pdp15 pm15 ppc1 tm15
m19: g18 pm19 tm19
m20: pm20 tm20
m21: pm21 tm21
m3c: tm3c
mat: pmat
mbs: pmbs tmbs
md1: tmd1
mdd: tmdd
med: tmed
mh1: amh1 h1r pmh1 tmh1
mh2: amh2 h2r mmh2 pmh2 tmh2
mh3: amh3 pmh3 smh3 tmh3
mic: omic tmic
mid: amid mmid pmid smid tmid
mkc: tmkc
mkm: amkm pmkm tmkm
mm2: tmm2
mm3: tmm3
mma: tmma
mmq: pmmq
moc: tmoc
mom: amom fmom pmom smom tmom wmom
mor: pmor tmor
mrd: pmrd
msc: fmsc tmsc
msh: amsh smsh tmsh
mtga: aa1 aa2 aa3 aa4 ana anb ea1 ea2 ea3 oana pa1 pana xana
mtgo: pmoa prm
mul: tmul
nau: tnau
ncc: pncc tncc
nec: tnec
nem: pnem
neo: aneo mneo pneo sneo tneo
nph: pnph tnph
ody: pody
ogw: pogw togw
onc: tonc
one: aone fone mone pone tone wone
ons: pons
ori: pori ps15 tori
otc: totc
otj: aotj potj totj
otp: totp
papac: palp
parl: pal02 pal03 pal04 pal05 pal06
parl2: pal00 pal01
past: pmic
pbook: phpr
pc2: opc2
pca: opca tpca
pcy: ppcy
peuro: pelp
phuk: psal
pip: tpip
planeswalker: cmb1 cmb2 ounk plst punk ulst unk
plc: pplc
pls: ppls
pmei: olgc ovnt
pmps: pmps07 pmps08 pmps09 pmps10 pmps11
pmtg2: pdp12 pmps06
psal: ps11
psum: sum
ptk: pptk
pxbox: pdtp
rav: pmps prav
rex: trex
rix: prix trix
rna: gk2 prna prw2 tgk2 trna
roe: proe troe
rtr: prtr trtr
rvr: trvr
scd: tscd
scg: pscg
shm: pshm tshm
snc: asnc msnc psnc ptsnc tsnc
soc: tsoc
soi: psoi tsoi
sok: psok
som: psom tsom
sos: asos psos tsos
spm: aspm pspm tspm
star: cp1 cp2 cp3 dbl f11 f12 f13 f14 f15 f16 f17 f18 g17 gdy hho j12 j13 j14 j15 j16 j17 j18 j19 lmar o90p olep p30a p30h p30m p30t pcbb pcel pewk pf19 pf20 pf23 pf24 pf25 pf26 pf27 pgpx ph17 ph18 ph19 ph20 ph21 ph22 ph23 phtr pjsc pl21 pl22 pl23 pl24 pl25 pl26 plg20 plg21 plg22 plg24 plg25 plny pltc pmda pnat ppp1 ppro pr23 prcq ps18 pspl pss2 pss3 pss4 pss5 psvc purl pw11 pw12 pw21 pw22 pw23 pw24 pw25 pw26 pw27 pwcs q06 q07 sch slc sld slp slu slx wdmu wmc wmkm wwoe
sth: psth
stx: astx mstx pstx sstx tstx
tdc: ttdc
tdm: atdm ptdm ttdm
thb: pthb tthb
ths: pths tfth thp1 tths
tla: atla ftla jtla ptla stla ttla
tle: atle ttle
tmc: ftmc ttmc
tmp: ptmp
tmt: atmt ttmt
tor: ptor
trc: atrc ttrc
trk: atrk ttrk
tsp: ptsp tsb
tsr: ptsr ttsr
uds: puds
ugl: tugl
ulg: pulg
uma: puma tuma
und: tund
unf: sunf tunf
unh: punh
usg: pal99 pusg
ust: pust tust
van: pvan
vis: mgb
voc: ovoc tvoc
vow: avow mvow pvow svow tvow
war: ps19 pwar twar
who: twho
woc: twoc
woe: awoe pwoe twoe
wwk: pwwk twwk
x2ps: itp
xln: pxln pxtc txln
y22: ymid yneo ysnc
y23: ybro ydmu yone
y24: ylci ymkm yotj ywoe
y25: yblb ydft ydsk yeoe ytdm
y26: yecl yfra ysos
zen: pzen tzen
znc: tznc
znr: aznr mznr pznr sznr tznr
`
    .trim()
    .split("\n")
    .flatMap((line) => {
      const [icon, codes] = line.split(": ");
      return codes!.split(" ").map((code) => [code, icon!] as const);
    }),
);

/** A provider response that cannot be used; `status` keeps a definitive 404 distinguishable from an outage. */
export class ImageProviderError extends Error {
  constructor(readonly status: number) {
    super(`Image request failed with HTTP ${status}.`);
    this.name = "ImageProviderError";
  }
}

/**
 * A provider-image byte cache, separate from catalog/collection facts. The caller
 * supplies the trusted per-user root; request fields can only select validated
 * identities below that root and cannot provide arbitrary paths.
 */
interface InflightFetch {
  controller: AbortController;
  work: Promise<{ bytes: Uint8Array }>;
  consumers: number;
  settled: boolean;
}

interface CacheEntry {
  contentType: string;
  sha256: string;
  byteLength: number;
}

// One store implementation serves both asset families: each asset supplies its
// exact source, content types, byte limit, manifest fields and byte validation.
interface CacheAsset<T extends CacheEntry> {
  paths: { image: string; manifest: string };
  sourceUri: string;
  accept: string;
  maxBytes: number;
  contentTypes: ReadonlySet<string>;
  matches(bytes: Uint8Array, contentType: string): boolean;
  createManifest(contentType: string, sha256: string, byteLength: number, fetchedAt: string): T;
  parseManifest(value: unknown): T;
}

export class PrintingImageCache {
  private readonly inflight = new Map<string, InflightFetch>();
  private readonly setSymbolRechecks = new Set<string>();
  // A store publishes its new image before the manifest that describes it. A
  // read landing in between must wait for, not delete, this rename pair.
  private readonly commits = new Map<string, Promise<void>>();

  /** `maxBytes` is an opt-in budget on stored image bytes; the oldest images are evicted past it. */
  constructor(
    private readonly rootDirectory: string,
    private readonly fetchImage: FetchLike = fetch,
    private readonly maxBytes?: number,
  ) {}

  async samplePictureBytes() {
    const directory = join(this.rootDirectory, "v1");
    let bytes = 0;
    let count = 0;
    for await (const name of glob("*/*/{small,normal}/*.img", { cwd: directory })) {
      const info = await stat(join(directory, name)).catch(() => undefined);
      if (!info?.isFile() || !info.size) continue;
      bytes += info.size;
      if (++count === 64) break;
    }
    return count ? bytes / count : undefined;
  }

  async has(request: PrintingImageCacheRequest): Promise<boolean> {
    const info = await stat(this.printingAsset(request).paths.image).catch((error) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    return info?.isFile() === true;
  }

  async removePicture(request: PrintingImageCacheRequest): Promise<number> {
    const { paths } = this.printingAsset(request);
    if (this.inflight.has(paths.image)) return 0;
    await this.commits.get(paths.image)?.catch(() => undefined);
    if (this.inflight.has(paths.image)) return 0;
    const info = await stat(paths.image).catch((error) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!info?.isFile()) return 0;
    await this.remove(paths.image, paths.manifest);
    return info.size;
  }

  async read(request: PrintingImageCacheRequest): Promise<CachedPrintingImage | undefined> {
    return this.readAsset(this.printingAsset(request));
  }

  async fetchAndStore(
    request: PrintingImageCacheRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<CachedPrintingImage> {
    return this.fetchAndStoreAsset(this.printingAsset(request), options);
  }

  async readSetSymbol(request: SetSymbolCacheRequest): Promise<CachedSetSymbol | undefined> {
    return this.readAsset(this.setSymbolAsset(request));
  }

  async fetchAndStoreSetSymbol(
    request: SetSymbolCacheRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<CachedSetSymbol> {
    return this.fetchAndStoreAsset(this.setSymbolAsset(request), options);
  }

  /**
   * Re-checks a cached set symbol at most once per cache instance. A changed
   * provider icon is promoted atomically; identical bytes refresh only fetchedAt;
   * any failure leaves the existing entry untouched.
   */
  async revalidateSetSymbol(
    request: SetSymbolCacheRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<CachedSetSymbol | undefined> {
    const asset = this.setSymbolAsset(request);
    const key = asset.paths.image;
    if (this.setSymbolRechecks.has(key)) return undefined;
    this.setSymbolRechecks.add(key);
    const cached = await this.readAsset(asset);
    if (!cached) return undefined;
    return this.fetchAndStoreFresh(asset, options.signal, cached);
  }

  private async readAsset<T extends CacheEntry>(
    asset: CacheAsset<T>,
  ): Promise<(T & { bytes: Uint8Array }) | undefined> {
    const { paths } = asset;
    try {
      for (let attempt = 0; ; attempt += 1) {
        const [manifestText, storedBytes] = await Promise.all([
          readFile(paths.manifest, "utf8"),
          readFile(paths.image),
        ]);
        const bytes = new Uint8Array(storedBytes);
        const manifest = asset.parseManifest(JSON.parse(manifestText));
        const sha256 = digest(bytes);
        if (
          bytes.byteLength === manifest.byteLength &&
          sha256 === manifest.sha256 &&
          asset.matches(bytes, manifest.contentType)
        ) {
          return { ...manifest, bytes };
        }
        // A store publishes the image before its manifest, and its commit may
        // finish before this check runs. Read once more (after any in-flight
        // commit) before treating a mismatch as corruption.
        if (attempt === 0) {
          await this.commits.get(paths.image)?.catch(() => undefined);
          continue;
        }
        await this.remove(paths.image, paths.manifest);
        return undefined;
      }
    } catch (error) {
      if (isMissing(error)) return undefined;
      if (error instanceof SyntaxError) {
        await this.remove(paths.image, paths.manifest);
        return undefined;
      }
      throw error;
    }
  }

  private async fetchAndStoreAsset<T extends CacheEntry>(
    asset: CacheAsset<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T & { bytes: Uint8Array }> {
    const key = asset.paths.image;
    let entry = this.inflight.get(key);
    if (!entry) {
      // The shared fetch is owned by a cache-level controller, not by any one
      // consumer. A single consumer's abort only cancels their own await; the
      // provider fetch is aborted only once the last consumer has left and only
      // while it is still in-flight.
      const controller = new AbortController();
      const work = this.fetchAndStoreOnce(asset, controller.signal);
      const created: InflightFetch = { controller, work, consumers: 0, settled: false };
      work.then(
        () => {
          created.settled = true;
        },
        () => {
          created.settled = true;
        },
      );
      this.inflight.set(key, created);
      entry = created;
    }
    entry.consumers += 1;
    try {
      return (await raceWithSignal(entry.work, options.signal)) as T & { bytes: Uint8Array };
    } finally {
      entry.consumers -= 1;
      if (entry.consumers === 0) {
        if (!entry.settled) entry.controller.abort();
        if (this.inflight.get(key) === entry) this.inflight.delete(key);
      }
    }
  }

  private async fetchAndStoreOnce<T extends CacheEntry>(
    asset: CacheAsset<T>,
    signal?: AbortSignal,
  ): Promise<T & { bytes: Uint8Array }> {
    const cached = await this.readAsset(asset);
    if (cached) return cached;
    return this.fetchAndStoreFresh(asset, signal);
  }

  private async fetchAndStoreFresh<T extends CacheEntry>(
    asset: CacheAsset<T>,
    signal?: AbortSignal,
    cached?: T & { bytes: Uint8Array },
  ): Promise<T & { bytes: Uint8Array }> {
    signal?.throwIfAborted();
    const response = await this.fetchImage(asset.sourceUri, {
      headers: {
        accept: asset.accept,
        "user-agent": SCRYFALL_USER_AGENT,
      },
      redirect: "error",
      signal,
    });
    if (response.status !== 200) throw new ImageProviderError(response.status);
    const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (!contentType || !asset.contentTypes.has(contentType)) {
      throw new Error("Image response has an unsupported content type.");
    }
    const advertisedLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(advertisedLength) && advertisedLength > asset.maxBytes) {
      throw new Error(`Image exceeds the ${asset.maxBytes}-byte size limit.`);
    }
    const bytes = await readBoundedBody(response, asset.maxBytes, signal);
    if (bytes.byteLength === 0) throw new Error("Image response is empty.");
    if (!asset.matches(bytes, contentType)) {
      throw new Error("Image response bytes do not match the declared content type.");
    }
    const sha256 = digest(bytes);
    const fetchedAt = new Date().toISOString();
    const manifest = asset.createManifest(contentType, sha256, bytes.byteLength, fetchedAt);

    if (cached?.sha256 === sha256) {
      // The provider still serves the same icon; only its freshness moves.
      const manifestTemporary = `${asset.paths.manifest}.${randomUUID()}.part`;
      try {
        await mkdir(dirname(asset.paths.manifest), { recursive: true });
        await writeFile(manifestTemporary, JSON.stringify(manifest), { flag: "wx" });
        signal?.throwIfAborted();
        await replaceFile(manifestTemporary, asset.paths.manifest);
      } catch (error) {
        await this.remove(manifestTemporary);
        throw error;
      }
      return { ...manifest, bytes };
    }

    await mkdir(dirname(asset.paths.image), { recursive: true });
    const suffix = randomUUID();
    const imageTemporary = `${asset.paths.image}.${suffix}.part`;
    const manifestTemporary = `${asset.paths.manifest}.${suffix}.part`;
    let commit: Promise<void> | undefined;
    try {
      await writeFile(imageTemporary, bytes, { flag: "wx" });
      await writeFile(manifestTemporary, JSON.stringify(manifest), { flag: "wx" });
      signal?.throwIfAborted();
      commit = (async () => {
        await replaceFile(imageTemporary, asset.paths.image);
        await replaceFile(manifestTemporary, asset.paths.manifest);
      })();
      this.commits.set(asset.paths.image, commit);
      try {
        await commit;
      } finally {
        if (this.commits.get(asset.paths.image) === commit) this.commits.delete(asset.paths.image);
      }
    } catch (error) {
      await this.remove(imageTemporary, manifestTemporary);
      // A manifest is the commit marker. Never leave an unverified image visible.
      if (!(await exists(asset.paths.manifest))) await rm(asset.paths.image, { force: true }).catch(() => undefined);
      throw error;
    }
    await this.pruneAfterStore(asset.paths).catch(() => undefined);
    return { ...manifest, bytes };
  }

  // Housekeeping never fails a store that already committed.
  private async pruneAfterStore(paths: { image: string; manifest: string }): Promise<void> {
    const directory = dirname(paths.image);
    const current = basename(paths.image, ".img");
    for (const name of await readdir(directory)) {
      if (name.startsWith(current) || !/\.(img|json)$/.test(name)) continue;
      await rm(join(directory, name), { force: true });
    }
    if (this.maxBytes === undefined) return;
    // shortcut: a budgeted cache walks its files on every store; keep a counter if hydration grows past tens of thousands of images.
    const files = await this.listEvictableImages();
    let total = files.reduce((sum, file) => sum + file.size, 0);
    // Oldest first; the image just stored and anything still being fetched stay.
    for (const file of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      if (total <= this.maxBytes) break;
      if (file.path === paths.image || this.inflight.has(file.path)) continue;
      await rm(file.path, { force: true });
      await rm(file.path.replace(/\.img$/, ".json"), { force: true });
      total -= file.size;
    }
  }

  private async listEvictableImages(): Promise<Array<{ path: string; size: number; mtimeMs: number }>> {
    const names = await readdir(join(this.rootDirectory, "v1"), { recursive: true }).catch(() => [] as string[]);
    const images = await Promise.all(
      names
        // Set symbols are tiny and bounded by their own limit; keep them out of
        // the card-image budget so a cache under pressure never loses them.
        .filter((name) => name.endsWith(".img") && name.split(/[\\/]/)[0] !== "sets")
        .map(async (name) => {
          const path = join(this.rootDirectory, "v1", name);
          const info = await stat(path).catch(() => undefined);
          return info ? { path, size: info.size, mtimeMs: info.mtimeMs } : undefined;
        }),
    );
    return images.filter((image): image is { path: string; size: number; mtimeMs: number } => image !== undefined);
  }

  private printingAsset(request: PrintingImageCacheRequest): CacheAsset<CacheManifest> {
    validateRequest(request);
    const uriHash = digest(Buffer.from(request.sourceUri)).slice(0, 24);
    const face = request.faceIndex === -1 ? "front" : `face-${request.faceIndex}`;
    const base = join(this.rootDirectory, "v1", request.printingId.toLowerCase(), face, request.size, uriHash);
    return {
      paths: { image: `${base}.img`, manifest: `${base}.json` },
      sourceUri: request.sourceUri,
      accept: "image/avif,image/webp,image/png,image/jpeg",
      maxBytes: MAX_IMAGE_BYTES[request.size],
      contentTypes: RASTER_TYPES,
      matches: matchesRasterType,
      createManifest: (contentType, sha256, byteLength, fetchedAt) => ({
        formatVersion: 1,
        ...request,
        contentType: contentType as CachedPrintingImage["contentType"],
        sha256,
        byteLength,
        fetchedAt,
      }),
      parseManifest: (value) => parseManifest(value, request),
    };
  }

  private setSymbolAsset(request: SetSymbolCacheRequest): CacheAsset<SetSymbolManifest> {
    validateSetSymbolRequest(request);
    const setCode = request.setCode.toLowerCase();
    const sourceUri = setSymbolUri(setCode);
    const base = join(
      setSymbolCacheDirectory(this.rootDirectory, setCode),
      digest(Buffer.from(sourceUri)).slice(0, 24),
    );
    return {
      paths: { image: `${base}.img`, manifest: `${base}.json` },
      sourceUri,
      accept: "image/svg+xml",
      maxBytes: MAX_SET_SYMBOL_BYTES,
      contentTypes: SVG_TYPES,
      matches: matchesSvg,
      createManifest: (_contentType, sha256, byteLength, fetchedAt) => ({
        formatVersion: 1,
        setCode,
        sourceUri,
        contentType: "image/svg+xml",
        sha256,
        byteLength,
        fetchedAt,
      }),
      parseManifest: (value) => parseSetSymbolManifest(value, setCode, sourceUri),
    };
  }

  private async remove(...paths: string[]): Promise<void> {
    await Promise.all(paths.map((path) => rm(path, { force: true })));
  }
}

export function isSetSymbolCode(value: string): boolean {
  return SET_SYMBOL_CODE.test(value);
}

/** The on-disk directory for one set symbol; the prefix keeps Windows device names safe. */
export function setSymbolCacheDirectory(rootDirectory: string, setCode: string): string {
  return join(rootDirectory, "v1", "sets", `set-${setCode.toLowerCase()}`);
}

function validateRequest(request: PrintingImageCacheRequest): void {
  if (!UUID.test(request.printingId)) throw new Error("Printing image cache requires a valid printing UUID.");
  if (!Number.isInteger(request.faceIndex) || request.faceIndex < -1 || request.faceIndex > 20) {
    throw new Error("Printing image cache face index is invalid.");
  }
  if (request.size !== "small" && request.size !== "normal") throw new Error("Printing image size is invalid.");
  let url: URL;
  try {
    url = new URL(request.sourceUri);
  } catch {
    throw new Error("Printing image URI is invalid.");
  }
  if (url.protocol !== "https:" || url.hostname !== "cards.scryfall.io" || url.username || url.password) {
    throw new Error("Printing image URI must use the approved Scryfall image host over HTTPS.");
  }
}

function validateSetSymbolRequest(request: SetSymbolCacheRequest): void {
  if (!isSetSymbolCode(request.setCode)) {
    throw new Error("Set symbol cache requires an alphanumeric set code.");
  }
}

export function setSymbolUri(setCode: string): string {
  const iconCode = SET_SYMBOL_ICON_ALIASES[setCode] ?? setCode;
  const sourceUri = `https://svgs.scryfall.io/sets/${iconCode}.svg?1796014800`;
  const url = new URL(sourceUri);
  if (
    url.protocol !== "https:" ||
    url.hostname !== "svgs.scryfall.io" ||
    url.username ||
    url.password ||
    url.pathname !== `/sets/${iconCode}.svg`
  ) {
    throw new Error("Set symbol URI must use the approved Scryfall SVG host over HTTPS.");
  }
  return sourceUri;
}

function parseManifest(value: unknown, request: PrintingImageCacheRequest): CacheManifest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SyntaxError("Invalid image-cache manifest.");
  const item = value as Record<string, unknown>;
  if (
    item.formatVersion !== 1 ||
    item.printingId !== request.printingId ||
    item.faceIndex !== request.faceIndex ||
    item.size !== request.size ||
    item.sourceUri !== request.sourceUri ||
    typeof item.contentType !== "string" ||
    !RASTER_TYPES.has(item.contentType) ||
    typeof item.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(item.sha256) ||
    !Number.isSafeInteger(item.byteLength) ||
    Number(item.byteLength) < 1 ||
    typeof item.fetchedAt !== "string" ||
    Number.isNaN(Date.parse(item.fetchedAt))
  ) {
    throw new SyntaxError("Image-cache manifest does not match the requested image.");
  }
  return item as unknown as CacheManifest;
}

function parseSetSymbolManifest(value: unknown, setCode: string, sourceUri: string): SetSymbolManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SyntaxError("Invalid set-symbol manifest.");
  }
  const item = value as Record<string, unknown>;
  if (
    item.formatVersion !== 1 ||
    item.setCode !== setCode ||
    item.sourceUri !== sourceUri ||
    item.contentType !== "image/svg+xml" ||
    typeof item.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(item.sha256) ||
    !Number.isSafeInteger(item.byteLength) ||
    Number(item.byteLength) < 1 ||
    Number(item.byteLength) > MAX_SET_SYMBOL_BYTES ||
    typeof item.fetchedAt !== "string" ||
    Number.isNaN(Date.parse(item.fetchedAt))
  ) {
    throw new SyntaxError("Set-symbol manifest does not match the requested symbol.");
  }
  return item as unknown as SetSymbolManifest;
}

async function readBoundedBody(response: Response, limit: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (!response.body) throw new Error("Image response has no body.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelOnAbort = () => {
    reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancelOnAbort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new Error(`Image exceeds the ${limit}-byte size limit.`);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancelOnAbort);
    reader.releaseLock();
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Races a shared in-flight result against one consumer's own abort signal. The
// shared work itself is never aborted here; the consumer simply stops waiting.
function raceWithSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Image fetch aborted"));
      return;
    }
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("Image fetch aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function matchesRasterType(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === "image/jpeg")
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (contentType === "image/png")
    return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  if (contentType === "image/webp")
    return bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP";
  if (contentType === "image/avif")
    return bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp" && ["avif", "avis"].includes(ascii(bytes, 8, 12));
  return false;
}

function matchesSvg(bytes: Uint8Array, contentType: string): boolean {
  if (contentType !== "image/svg+xml") return false;
  const text = new TextDecoder().decode(bytes);
  return /^\s*(?:<\?xml[\s\S]*?\?>\s*)?<svg(?:\s|>)/i.test(text);
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}
