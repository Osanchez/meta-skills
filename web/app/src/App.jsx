import { lazy, Suspense, useEffect } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { useTheme } from './theme.js';
import { useApi } from './useApi.js';
import { api, CAPTURE_CHANGED } from './api.js';
import { Loading } from './components/ui.jsx';
import { setDisplayTimeZone, useDisplayTimeZone } from './time.js';
import { useProviders } from './hooks/useProviders.js';
import { captureHealthText } from './reviewTerms.js';
import { missingKeysText, localRunnerOn, localStatusView, selectedRunner } from './providerJobs.js';

// Route-level code splitting: one chunk per view, loaded on first visit. The single bundle had
// grown to ~548 kB (react-markdown alone is a large share, and only two views use it) — every
// page paid for every other page's dependencies up front.
const Dashboard = lazy(() => import('./views/Dashboard.jsx'));
const Skills = lazy(() => import('./views/Skills.jsx'));
const Mods = lazy(() => import('./views/Mods.jsx'));
const Workflows = lazy(() => import('./views/Workflows.jsx'));
const Mcps = lazy(() => import('./views/Mcps.jsx'));
const AssetsLayout = lazy(() => import('./views/Assets.jsx'));
const Evals = lazy(() => import('./views/Evals.jsx'));
const Settings = lazy(() => import('./views/Settings.jsx'));
const Review = lazy(() => import('./views/Review.jsx'));
const Schedules = lazy(() => import('./views/Schedules.jsx'));

const TABS = [
  { to: '/dashboard', label: 'Dashboard' },
  { to: '/assets', label: 'Assets' },
  { to: '/evals', label: 'Evaluation' },
  { to: '/review', label: 'Review' },
  { to: '/schedules', label: 'Schedules' },
  { to: '/settings', label: 'Settings' },
];

/** The Skills tab became Assets › Skills. An old `/skills/<name>?tab=Tests` bookmark keeps its
 *  name and its query, so it lands on the same page rather than on the list. */
function SkillRedirect() {
  const { name } = useParams();
  const { search } = useLocation();
  return <Navigate to={`/assets/skills${name ? `/${encodeURIComponent(name)}` : ''}${search}`} replace />;
}

function HealthDots() {
  const { data, reload } = useApi(() => api.health(), []);
  useEffect(() => {
    window.addEventListener(CAPTURE_CHANGED, reload);
    return () => window.removeEventListener(CAPTURE_CHANGED, reload);
  }, [reload]);
  const settings = useApi(() => api.settings(), []);
  const providers = useProviders().data;
  const local = localRunnerOn(providers);
  const helper = useApi(() => (local ? api.localRunner() : Promise.resolve(null)), [local]);
  if (!data) return null;
  // Which key each job actually needs, from the saved per-job providers and the registry's key flags.
  const keyProblem = settings.data?.settings && providers ? missingKeysText(settings.data.settings, providers) : null;
  const runner = selectedRunner(providers);
  const program = local ? localStatusView(helper.data, runner, helper.error) : null;
  // Only the two inputs the pipeline cannot run without, and that nothing else on screen reports.
  // `scheduler` and `delivery` were dropped: the Schedules page already shows per-job state far more
  // usefully than one aggregate dot, and the GitHub token is a Settings concern that matters at the
  // moment you open a PR, not on every page. A always-visible light that nobody acts on is noise,
  // and noise next to a real signal makes the real signal easier to miss.
  const items = [
    ['capture', data.capture?.enabled, captureHealthText(data.capture)],
    ['providers', providers && settings.data?.settings ? !keyProblem : null,
      !providers || !settings.data?.settings ? 'Checking which provider keys are set.'
        : keyProblem ?? 'Every job uses a provider whose API key is set.'],
  ];
  if (program) items[1] = ['providers', program.state === 'ready', `Model jobs run in ${runner?.program ?? 'a program'} on this Mac. ${program.text}`];
  return (
    <div className="hidden md:flex items-center gap-2">
      {items.map(([label, on, title]) => (
        <span key={label} title={title}
          className="inline-flex items-center gap-1.5 rounded-pill border border-hair bg-panel px-2.5 py-1 text-[11px] text-muted">
          <span className={`h-1.5 w-1.5 rounded-full ${on ? 'bg-ok shadow-[0_0_0_2px_var(--accent-soft)]' : 'bg-hair-strong'}`} />
          {label}
        </span>
      ))}
    </div>
  );
}

function TopBar() {
  const [theme, toggle] = useTheme();
  return (
    <header className="sticky top-0 z-40 border-b border-hair backdrop-blur-2xl"
      style={{ background: 'color-mix(in srgb, var(--bg) 62%, transparent)' }}>
      {/* `min-w-0` on the nav and `shrink-0` on its neighbours are the whole fix for a real bug:
          seven tabs at a fixed px-4 are ~840px of content, and a flex item defaults to
          `min-width: auto`, so the nav refused to shrink below that and pushed the PAGE wide —
          120px of horizontal scroll at a 600px viewport, on every route. The overflow belongs
          inside the nav, which scrolls; the logo and the theme toggle must stay put while it does.
          Same failure the file viewer had, reached from the other direction. */}
      <div className="flex h-14 w-full items-center gap-6 px-6 2xl:px-10">
        <span className="inline-flex shrink-0 items-center rounded-md bg-[#fdfdfb] px-2.5 py-1 shadow-sm">
          <img src="/img/metaskills-logo.svg" alt="MetaSkills" className="block h-[15px] w-auto" />
        </span>
        <nav className="no-scrollbar flex min-w-0 flex-1 items-center overflow-x-auto">
          {TABS.map((t, i) => (
            <NavLink key={t.to} to={t.to}
              className={({ isActive }) =>
                `relative shrink-0 whitespace-nowrap px-4 py-2 text-sm transition-colors duration-300 ease-spring ${i ? 'border-l border-hair' : ''} ${isActive ? 'text-ink' : 'text-muted hover:text-ink'}`}>
              {({ isActive }) => (
                <span className={`pb-1 ${isActive ? 'border-b-2 border-accent' : ''}`}>{t.label}</span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="flex shrink-0 items-center gap-3">
          <HealthDots />
          <button className="btn !rounded-full !p-2" onClick={toggle} title="Toggle theme" aria-label="Toggle theme">
            {theme === 'dark' ? '☾' : '☀'}
          </button>
        </div>
      </div>
    </header>
  );
}

export default function App() {
  // Times are stored in UTC and shown in the configured zone (Settings), or this browser's own
  // zone when none is set. Keying the page on the zone re-renders every timestamp when it changes.
  const zone = useDisplayTimeZone();
  useEffect(() => {
    api.settings().then((d) => setDisplayTimeZone(d?.settings?.['web.displayTimeZone']?.value || '')).catch(() => {});
  }, []);
  return (
    <>
      <TopBar />
      <main key={zone} className="w-full px-6 py-8 2xl:px-10">
        <Suspense fallback={<Loading label="Loading…" />}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/dashboard" element={<Dashboard />} />
          {/* The tab was called Metrics until it grew into the landing page. Kept as a redirect so
              an existing bookmark still lands somewhere rather than on a blank route. The API is
              still /api/metrics/* — that is a different surface and renaming it would be churn. */}
          <Route path="/metrics" element={<Navigate to="/dashboard" replace />} />
          {/* Any unknown path lands on the dashboard rather than rendering an empty shell. The
              server serves index.html for every path, so without this a removed or mistyped route
              is a blank page with working navigation. */}
          <Route path="*" element={<Navigate to="/dashboard" replace />} />
          <Route path="/assets" element={<Navigate to="/assets/skills" replace />} />
          <Route path="/assets/skills" element={<AssetsLayout><Skills /></AssetsLayout>} />
          <Route path="/assets/skills/:name" element={<AssetsLayout><Skills /></AssetsLayout>} />
          <Route path="/assets/mods" element={<AssetsLayout><Mods /></AssetsLayout>} />
          <Route path="/assets/mods/:name" element={<AssetsLayout><Mods /></AssetsLayout>} />
          <Route path="/assets/workflows" element={<AssetsLayout><Workflows /></AssetsLayout>} />
          <Route path="/assets/workflows/:name" element={<AssetsLayout><Workflows /></AssetsLayout>} />
          <Route path="/assets/mcps" element={<AssetsLayout><Mcps /></AssetsLayout>} />
          <Route path="/assets/mcps/:name" element={<AssetsLayout><Mcps /></AssetsLayout>} />
          <Route path="/skills" element={<SkillRedirect />} />
          <Route path="/skills/:name" element={<SkillRedirect />} />
          <Route path="/evals" element={<Evals />} />
          <Route path="/review" element={<Review />} />
          {/* The Atlas is a dashboard widget now, not a page (widgets/Atlas.jsx). Its old URL and the
              retired labelling surfaces that redirected to it land on the dashboard.
              Calibrate, its history, and Sort are all retired labelling surfaces — the pair screen
              produced 55 proxy labels in months, and its Sort replacement was never used once (one
              deck drawn, zero placements). Bookmarks land on the dashboard rather than 404ing. */}
          <Route path="/atlas" element={<Navigate to="/dashboard" replace />} />
          <Route path="/sort" element={<Navigate to="/dashboard" replace />} />
          <Route path="/calibrate" element={<Navigate to="/dashboard" replace />} />
          <Route path="/calibrate/:pairId" element={<Navigate to="/dashboard" replace />} />
          <Route path="/history" element={<Navigate to="/dashboard" replace />} />
          <Route path="/schedules" element={<Schedules />} />
          <Route path="/settings" element={<Settings />} />
        </Routes>
        </Suspense>
      </main>
    </>
  );
}
