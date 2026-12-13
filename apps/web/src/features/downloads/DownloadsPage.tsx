import { EXTENSION_RELEASES_URL, QUICK_SAVE_PATH, SHORTCUT_NAME, SHORTCUT_VERSION, type DownloadBrowser, type DownloadsResponse, type ShortcutGrant } from '@nexus/shared';
import { ArrowLeft, Check, ChevronLeft, Copy, Download, ExternalLink, LogIn, Puzzle, Share, Smartphone } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { PageBackdrop } from '../../components/PageBackdrop';
import { toast } from '../../components/toast-store';
import { ToastHost } from '../../components/ToastHost';
import { useConfigStore } from '../../data/config-store';
import { accountLabel, checkIdentity, loadAuthOptions, useIdentity } from '../../data/identity';
import { downloadsApi, HttpError, NetworkError, type AccountFolder } from '../../data/transport';
import { cn } from '../../lib/cn';
import { useViewport } from '../../lib/hooks';
import { shortcutFolderOptions } from '../settings/pages/DevicesSection';
import { Button, CompactContext, Segmented, Spinner, Tag, useCompact } from '../settings/ui';

/**
 * v0.5 下载中心 (/downloads): the clients of Nexus Portal — the browser extension (Chrome / Edge) and
 * the iOS / iPadOS 快捷指令 「收藏到 Nexus」. Public: anyone can read it and download; signing in is
 * only needed to make a 快捷指令 authorization. Versions, sizes and checksums come from the server
 * (built into the image from the same commit), never from this file. Only clients that exist are
 * listed: a new one is one more card.
 */
export default function DownloadsPage() {
  const { w } = useViewport();
  const compact = w < 720;
  const [info, setInfo] = useState<DownloadsResponse | 'failed' | null>(null);
  const load = () => {
    setInfo(null);
    downloadsApi.info().then(setInfo, () => setInfo('failed'));
  };
  useEffect(load, []);
  // The page is public: behind it, the wallpaper only of a collection this browser is already showing.
  const shown = useConfigStore((s) => s.ready && !(s.space === 'account' && s.auth === 'anonymous'));
  const apple = isAppleMobile();
  const cards = [<ExtensionCard key="ext" info={info} onRetry={load} />, <ShortcutCard key="ios" info={info} apple={apple} />];

  return (
    <CompactContext.Provider value={compact}>
      <div className={cn('fixed inset-0 overflow-clip bg-base', compact && 'nx-touch')} style={{ height: '100dvh' }}>
        {shown && <PageBackdrop />}
        <div className="nx-scroll-hidden absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-contain">
          {compact ? (
            <div className="sticky top-0 z-5 flex h-12 items-center px-2 backdrop-blur-[24px]" style={{ paddingTop: 'env(safe-area-inset-top)', background: 'rgb(var(--nx-s1-rgb)/0.72)' }}>
              <Link to="/" className="flex h-11 items-center gap-0.5 pr-2.5 pl-1 text-[16px] text-amber-hi no-underline">
                <ChevronLeft className="size-[22px]" />
                首页
              </Link>
              <h1 className="absolute right-24 left-24 m-0 truncate text-center text-[16px] font-semibold">下载中心</h1>
            </div>
          ) : (
            <header className="flex h-16 items-center gap-4 border-b border-ink/6 pr-7 pl-5">
              <Link to="/" className="flex h-9 items-center gap-2 rounded-[10px] pr-3 pl-2 text-[13.5px] text-ink/78 no-underline transition-colors duration-140 hover:bg-ink/8">
                <ArrowLeft className="size-4" />
                返回首页
              </Link>
              <span className="h-[18px] w-px bg-ink/12" />
              <span className="flex items-center gap-[9px] text-[15px] font-semibold">
                <span className="size-2 rounded-full bg-amber" style={{ boxShadow: '0 0 12px rgb(var(--nx-amber-rgb)/0.7)' }} />
                Nexus 下载中心
              </span>
            </header>
          )}
          <main className={cn('mx-auto box-border flex max-w-[880px] flex-col', compact ? 'gap-5 px-4 pt-4' : 'gap-7 px-8 pt-10')} style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 64px)' }}>
            {!compact && (
              <div className="flex flex-col gap-2">
                <h1 className="m-0 text-[28px] font-medium tracking-[-0.01em]">下载中心</h1>
                <p className="m-0 text-[14px] leading-[1.7] text-ink/56">在电脑和手机上更顺手地使用 Nexus：浏览器扩展把新标签页换成你的首页，iPhone 和 iPad 上的快捷指令让任何 App 都能一键收藏网页。收藏通过你的 Nexus 账号在各处同步。</p>
              </div>
            )}
            {/* On an iPhone or iPad the 快捷指令 is what can be installed here: it comes first. */}
            {apple ? [...cards].reverse() : cards}
          </main>
        </div>
        <ToastHost variant={compact ? 'mobile' : 'desktop'} bottom="calc(env(safe-area-inset-bottom) + 24px)" durationMs={5000} />
      </div>
    </CompactContext.Provider>
  );
}

/** iPhone / iPad (an iPad asks for the desktop site and says 「Macintosh」, but it has a touch screen). */
export function isAppleMobile(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): boolean {
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1);
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast({ msg: `已复制${what}`, tone: 'ok' });
  } catch {
    toast({ msg: '无法自动复制：请长按选中后手动复制', tone: 'warn' });
  }
}

const card = 'flex flex-col rounded-[20px] bg-ink/[0.045] shadow-[inset_0_0_0_1px_rgb(var(--nx-ink-rgb)/0.05)]';
const linkButton = 'inline-flex h-10 items-center justify-center gap-2 rounded-xl px-4 text-[13.5px] no-underline transition-colors duration-140';
const primaryLink = cn(linkButton, 'bg-amber font-semibold text-on-amber hover:bg-amber-hi');
const secondaryLink = cn(linkButton, 'bg-ink/9 text-ink hover:bg-ink/15');

function ClientCard({ id, icon, title, tags, version, intro, features, children, compact }: { id: string; icon: ReactNode; title: string; tags: string[]; version: ReactNode; intro: string; features: string[]; children: ReactNode; compact: boolean }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cn(card, compact ? 'gap-4 p-4' : 'gap-5 p-6')}>
      <div className="flex items-start gap-4">
        <span className="grid size-11 flex-none place-items-center rounded-xl bg-ink/8 text-amber">{icon}</span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <h2 id={`${id}-title`} className="m-0 text-[18px] font-medium">
            {title}
          </h2>
          <div className="flex flex-wrap items-center gap-1.5">
            {tags.map((t) => (
              <Tag key={t}>{t}</Tag>
            ))}
            <span className="text-[12.5px] text-ink/56">{version}</span>
          </div>
        </div>
      </div>
      <p className="m-0 text-[13.5px] leading-[1.7] text-ink/66">{intro}</p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {features.map((f) => (
          <li key={f} className="flex items-start gap-2.5 text-[13.5px] leading-[1.6]">
            <Check aria-hidden className="mt-[3px] size-4 flex-none text-ok" />
            <span>{f}</span>
          </li>
        ))}
      </ul>
      {children}
    </section>
  );
}

function Steps({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2.5">
      <h3 className="m-0 text-[13px] font-medium text-ink/56">{title}</h3>
      <ol className="m-0 flex list-none flex-col gap-2.5 p-0 [counter-reset:step]">{children}</ol>
    </div>
  );
}

function Step({ children }: { children: ReactNode }) {
  return (
    <li className="flex items-start gap-3 text-[13.5px] leading-[1.65] [counter-increment:step] before:mt-px before:grid before:size-[22px] before:flex-none before:place-items-center before:rounded-full before:bg-ink/9 before:text-[12px] before:text-ink/70 before:content-[counter(step)]">
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

const Code = ({ children }: { children: ReactNode }) => <code className="rounded-md bg-ink/8 px-1.5 py-0.5 font-mono text-[12.5px] break-all">{children}</code>;

// ── 浏览器扩展 ───────────────────────────────────────────────────────────────

const BROWSER_NAME: Record<DownloadBrowser, string> = { chrome: 'Chrome', edge: 'Edge' };
const mb = (bytes: number) => (bytes >= 102_400 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

function ExtensionCard({ info, onRetry }: { info: DownloadsResponse | 'failed' | null; onRetry(): void }) {
  const compact = useCompact();
  const [browser, setBrowser] = useState<DownloadBrowser>(() => (/Edg\//.test(navigator.userAgent) ? 'edge' : 'chrome'));
  const ext = info && info !== 'failed' ? info.extension : null;
  const releases = ext?.releaseUrl ?? (info && info !== 'failed' ? info.releasesUrl : EXTENSION_RELEASES_URL);
  const page = browser === 'edge' ? 'edge://extensions' : 'chrome://extensions';
  return (
    <ClientCard
      id="extension"
      compact={compact}
      icon={<Puzzle className="size-5" />}
      title="Nexus 新标签页 · 浏览器扩展"
      tags={['Chrome', 'Edge', 'Windows · macOS · Linux']}
      version={info === null ? '正在读取版本…' : ext ? `版本 ${ext.version}` : '最新版本见 GitHub'}
      intro="把浏览器的新标签页换成你的 Nexus 首页，并在浏览网页时一键收藏。"
      features={[
        '新标签页直接显示你的首页：页面打包在扩展里，打开时不跳转、不等网络',
        '工具栏按钮和右键菜单一键收藏当前网页或链接，可选分组',
        '不登录也能用（收藏保存在扩展里）；连接 Nexus 账号后，与网页版、iPhone 快捷指令同步',
        '权限最少：只申请存储、当前标签页、右键菜单，以及你连接的那一个服务器地址',
      ]}
    >
      {compact && <p className="m-0 rounded-xl bg-ink/6 px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-ink/62">浏览器扩展需要在电脑上的 Chrome 或 Edge 中安装，手机浏览器不支持扩展。</p>}
      <div className="flex flex-col gap-2.5">
        {info === null ? (
          <span className="flex items-center gap-2 text-[13px] text-ink/56">
            <Spinner />
            正在读取下载信息…
          </span>
        ) : ext ? (
          <div className="flex flex-wrap gap-2.5">
            {ext.files.map((f) => (
              <a key={f.browser} href={f.url} download={f.name} className={f.browser === browser ? primaryLink : secondaryLink}>
                <Download className="size-4" />
                下载 {BROWSER_NAME[f.browser]} 版（{mb(f.size)}）
              </a>
            ))}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-[13px] leading-[1.6] text-ink/62">{info === 'failed' ? '暂时读不到本站的下载信息。' : '本站没有提供安装包。'}可以到 GitHub 下载「ext-v」开头的最新版本，文件名是 nexus-portal-chrome-v版本号.zip（Edge 用 nexus-portal-edge-v版本号.zip）。</p>
            <div className="flex flex-wrap gap-2.5">
              <a href={releases} target="_blank" rel="noopener noreferrer" className={primaryLink}>
                <ExternalLink className="size-4" />
                到 GitHub 下载
              </a>
              {info === 'failed' && <Button onClick={onRetry}>重试</Button>}
            </div>
          </div>
        )}
        {ext && (
          <details className="text-[12.5px] text-ink/56">
            <summary className="cursor-pointer select-none">文件校验（SHA-256）与 GitHub 下载</summary>
            <div className="mt-2 flex flex-col gap-2">
              {ext.files.map((f) => (
                <div key={f.name} className="flex flex-wrap items-center gap-2">
                  <span className="text-ink/70">{f.name}</span>
                  <code className="font-mono text-[11.5px] break-all text-ink/56">{f.sha256}</code>
                  <button type="button" onClick={() => void copy(f.sha256, ' SHA-256')} aria-label={`复制 ${f.name} 的 SHA-256`} className="grid size-7 place-items-center rounded-lg border-0 bg-transparent text-ink/56 hover:bg-ink/8">
                    <Copy className="size-3.5" />
                  </button>
                </div>
              ))}
              <a href={ext.releaseUrl} target="_blank" rel="noopener noreferrer" className="text-amber-hi">
                在 GitHub 查看此版本（ext-v{ext.version}）
              </a>
            </div>
          </details>
        )}
      </div>
      <div className="flex flex-col gap-3">
        <Segmented<DownloadBrowser> label="选择浏览器" value={browser} onChange={setBrowser} options={[{ value: 'chrome', label: 'Chrome' }, { value: 'edge', label: 'Edge' }]} size="sm" className="self-start" />
        <Steps title={`在 ${BROWSER_NAME[browser]} 中安装`}>
          <Step>下载上面的 {BROWSER_NAME[browser]} 版 ZIP。</Step>
          {browser === 'chrome' ? (
            <>
              <Step>
                在地址栏打开 <Code>{page}</Code>，打开右上角的「开发者模式」。
              </Step>
              <Step>把 ZIP 拖到这个页面上；也可以先解压到一个以后不再移动的文件夹，再点「加载已解压的扩展程序」选择它。</Step>
              <Step>扩展会自动打开欢迎页。之后第一次按 Ctrl + T（Mac 上 ⌘ + T）时，如果 Chrome 询问是否保留新标签页的更改，选择「保留」。</Step>
            </>
          ) : (
            <>
              <Step>把 ZIP 解压到一个以后不再移动的文件夹（文件夹里直接就是 manifest.json）。</Step>
              <Step>
                在地址栏打开 <Code>{page}</Code>，打开「开发人员模式」，点「加载解压缩的扩展」，选择刚才的文件夹。
              </Step>
              <Step>扩展会自动打开欢迎页。如果 Edge 询问是否保留新标签页的更改，选择「保留」。</Step>
            </>
          )}
          <Step>想同步：在欢迎页或扩展的选项页填写本站地址 <Code>{location.origin}</Code>，再回到 Nexus「设置 › 账号与同步」核对连接码并允许。</Step>
        </Steps>
        <p className="m-0 text-[12.5px] leading-[1.65] text-ink/52">
          更新：{browser === 'chrome' ? '把新版本的 ZIP 拖到 chrome://extensions，或' : ''}把新版本解压覆盖原来的文件夹，再点扩展卡片上的刷新按钮。不要先点「移除」——移除会删掉扩展里的收藏和连接。开发者模式安装的扩展不会自动更新。
        </p>
      </div>
    </ClientCard>
  );
}

// ── iOS / iPadOS 快捷指令 ─────────────────────────────────────────────────────

function ShortcutCard({ info, apple }: { info: DownloadsResponse | 'failed' | null; apple: boolean }) {
  const compact = useCompact();
  const installUrl = info && info !== 'failed' ? info.shortcut.installUrl : null;
  const endpoint = `${location.origin}${QUICK_SAVE_PATH}`;
  return (
    <ClientCard
      id="shortcut"
      compact={compact}
      icon={<Smartphone className="size-5" />}
      title="收藏到 Nexus · iOS 快捷指令"
      tags={['iPhone', 'iPad']}
      version={`快捷指令 ${SHORTCUT_VERSION} · 使用系统自带的「快捷指令」App`}
      intro="在 Safari、Chrome、Edge 或任何能分享网址的 App 里，点「分享」→「收藏到 Nexus」，网页就保存到你的 Nexus 收藏。不用打开 Nexus，也不用重新登录。"
      features={[
        '只发送网址，网页标题由 Nexus 自动获取：先用域名保存、马上显示结果，标题随后补上（你改过的标题不会被覆盖）',
        '保存到你选定的分组；已经收藏过的网址不会重复保存，会告诉你它在哪个分组',
        '屏幕上直接显示结果，例如「已收藏「标题」到「工作」」',
        '网页版、浏览器扩展和其他设备随后同步看到新收藏',
        '授权码只能添加收藏：不能读取、修改或删除你的收藏；可以随时单独撤销',
      ]}
    >
      <Steps title="安装与授权">
        <Step>
          <div className="flex flex-col gap-2.5">
            <span>登录后生成一个授权码（只给这个快捷指令用）。</span>
            <GrantPanel />
          </div>
        </Step>
        <Step>
          {installUrl ? (
            <div className="flex flex-col gap-2.5">
              <span>
                {apple ? '点下面的按钮，在「快捷指令」App 中添加。' : '在 iPhone 或 iPad 上打开本页，点下面的按钮添加。'}添加时会问两个问题：服务器地址填 <Code>{location.origin}</Code>（结尾不要带 /），授权码粘贴上一步生成的 <Code>nxd_…</Code>。输入框里预先显示的 <Code>https://home.example.com</Code> 和 <Code>nxd_</Code> 只是示例，要换成你自己的。
              </span>
              <a href={installUrl} target="_blank" rel="noopener noreferrer" className={cn(primaryLink, 'self-start')}>
                <Download className="size-4" />
                添加「收藏到 Nexus」快捷指令
              </a>
              {!apple && <span className="text-[12.5px] text-ink/52">在 iPhone 上打开：<Code>{`${location.origin}/downloads`}</Code></span>}
            </div>
          ) : (
            <span>在「快捷指令」App 里按下面「手动创建」的步骤做一个（约 3 分钟）。本站还没有提供一键添加的链接。</span>
          )}
        </Step>
        <Step>
          打开任意网页，点「分享」<Share aria-label="分享图标" className="mx-0.5 inline size-3.5 align-[-2px]" />，在列表里选「{installUrl ? SHORTCUT_NAME : '收藏到 Nexus'}」（没看到就滑到列表最后点「编辑操作…」把它加进来）。第一次运行时 iOS 会询问是否允许连接到 <Code>{location.host}</Code>，选「允许」。
        </Step>
      </Steps>
      <details open={!installUrl} className="rounded-2xl bg-ink/[0.035] px-4 py-3">
        <summary className="cursor-pointer text-[13.5px] font-medium select-none">手动创建快捷指令</summary>
        <ol className="mt-3 mb-1 flex flex-col gap-2 pl-5 text-[13px] leading-[1.7] text-ink/80">
          <li>打开「快捷指令」App，点右上角「+」新建，把名称改为「收藏到 Nexus」。</li>
          <li>点底部的 ⓘ（详细信息），打开「在共享表单中显示」。回到编辑页，把顶部「接收…输入」里的类型改为只接收「URL」「Safari 网页」和「文本」。</li>
          <li>
            添加操作「获取 URL 的内容」：网址填 <Code>{endpoint}</Code>；展开后方法选「POST」；「头部」添加一项，键 <Code>Authorization</Code>，值 <Code>Bearer 你的授权码</Code>（Bearer 后面有一个空格）；「请求体」选「JSON」，添加文本字段 <Code>url</Code>，值选变量「快捷指令输入」。只传网址就够了：网页标题由 Nexus 获取，先用域名保存，随后自动换成网页标题。
          </li>
          <li>
            添加操作「获取词典值」：获取 <Code>message</Code> 的值，词典选上一步的「URL 的内容」。
          </li>
          <li>添加操作「显示通知」，内容选「词典值」。完成。</li>
        </ol>
        <p className="m-0 text-[12.5px] leading-[1.6] text-ink/52">保存失败（例如授权码被撤销）时，通知里同样会说明原因和怎么做。如果 iOS 提示「网络连接已中断」或「请求超时」，说明这次请求没有送到 Nexus（常见于网络切换、代理或 VPN 不稳定）：换个网络或稍后重新分享即可，同一个网址不会重复保存。界面名称可能因 iOS 版本略有不同。</p>
      </details>
      <p className="m-0 text-[12.5px] leading-[1.65] text-ink/52">管理：在 Nexus「设置 › 账号与同步 › iOS 快捷指令」里查看每个授权码最近的使用时间、改保存到的分组，或撤销。换手机或丢了手机，撤销旧的再生成一个新的即可。</p>
    </ClientCard>
  );
}

/** Step 1: sign in (only here), pick the group, make the authorization — shown once, with copy buttons. */
function GrantPanel() {
  const identity = useIdentity();
  const [folders, setFolders] = useState<AccountFolder[] | null>(null);
  const [folderId, setFolderId] = useState('none');
  const [busy, setBusy] = useState(false);
  const [grant, setGrant] = useState<ShortcutGrant | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    void loadAuthOptions();
    void checkIdentity();
  }, []);
  useEffect(() => {
    if (identity.status === 'signed-in' && !folders) void downloadsApi.folders().then(setFolders, () => setFolders([]));
  }, [identity.status, folders]);

  const create = async () => {
    setBusy(true);
    setError('');
    try {
      setGrant(await downloadsApi.createShortcut({ folderId: folderId === 'none' ? null : folderId }));
    } catch (e) {
      if (e instanceof HttpError && e.status === 401) void checkIdentity();
      setError(e instanceof HttpError ? e.message : e instanceof NetworkError ? '无法连接 Nexus 服务端，请检查网络后重试' : '生成失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const signIn = () => {
    if (!navigator.onLine) return setError('当前离线：连上网络后再登录');
    location.assign(`/auth/login?${new URLSearchParams({ returnTo: '/downloads#shortcut' })}`);
  };

  if (identity.status === 'unknown' || identity.status === 'checking')
    return (
      <span className="flex items-center gap-2 text-[13px] text-ink/56">
        <Spinner />
        正在确认登录状态…
      </span>
    );
  if (identity.status === 'offline' || identity.status === 'unavailable') return <span className="text-[13px] text-ink/62">暂时无法连接 Nexus 服务端，请检查网络后刷新本页。</span>;
  if (identity.status !== 'signed-in')
    return (
      <div className="flex flex-col gap-2 rounded-2xl bg-ink/[0.035] p-3.5">
        <span className="text-[13px] leading-[1.6] text-ink/66">生成授权码需要登录你的 Nexus 账号；登录只在这一步需要，快捷指令以后不再需要登录。</span>
        {identity.options?.oidc ? (
          <Button variant="primary" className="self-start" onClick={signIn}>
            <LogIn className="size-[15px]" />
            登录 Nexus
          </Button>
        ) : (
          <Link to="/" className={cn(primaryLink, 'self-start')}>
            <LogIn className="size-[15px]" />
            到首页登录
          </Link>
        )}
        {error && <span className="text-[12.5px] text-danger-ink">{error}</span>}
      </div>
    );

  if (grant)
    return (
      <div className="flex flex-col gap-3 rounded-2xl bg-ink/[0.035] p-3.5" aria-live="polite">
        <span className="flex items-center gap-2 text-[13.5px] font-medium">
          <Check className="size-4 text-ok" />
          已生成「{grant.device.name}」的授权码
        </span>
        <Credential label="Nexus 地址" value={location.origin} />
        <Credential label="授权码" value={grant.token} secret />
        <span className="text-[12.5px] leading-[1.6] text-[var(--nx-warn-ink)]">授权码只显示这一次，离开本页后无法再查看。忘了就再生成一个，并在设置里撤销旧的。不要发给别人：拿到它的人可以往你的收藏里添加内容。</span>
      </div>
    );

  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-ink/[0.035] p-3.5">
      <span className="text-[13px] text-ink/66">将保存到账号「{accountLabel(identity.me)}」。</span>
      <label className="flex flex-col gap-1.5 text-[13px] text-ink/80">
        收藏保存到
        <select value={folderId} onChange={(e) => setFolderId(e.target.value)} disabled={!folders} className="box-border h-11 w-full max-w-[360px] rounded-[10px] border-0 bg-ink/9 px-3 text-[15px] text-ink outline-none">
          {(folders ? shortcutFolderOptions(folders) : [{ id: 'none', label: '未分组' }]).map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <Button variant="primary" className="self-start" disabled={busy} onClick={() => void create()}>
        {busy ? <Spinner /> : null}
        生成授权码
      </Button>
      {error && <span className="text-[12.5px] text-danger-ink">{error}</span>}
    </div>
  );
}

function Credential({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12px] text-ink/52">{label}</span>
      <div className="flex items-center gap-2">
        <code className={cn('min-w-0 flex-1 rounded-[10px] bg-ink/8 px-3 py-2.5 font-mono text-[13px] break-all select-all', secret && 'text-amber-hi')}>{value}</code>
        <Button onClick={() => void copy(value, label)} aria-label={`复制${label}`}>
          <Copy className="size-[15px]" />
          复制
        </Button>
      </div>
    </div>
  );
}

