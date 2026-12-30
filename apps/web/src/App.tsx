import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, HashRouter, Routes, Route, Navigate } from "react-router-dom";
import { isDesktop } from "@/lib/desktop";
import { DeepLinkForwarder, PwaBridge, ROUTE_IDS, RootToaster, SwMessageBridge, UiRoute, VersionedLayout } from "@v2/switch";

const Router = isDesktop() ? HashRouter : ({ children }: { children: React.ReactNode }) => <BrowserRouter basename="/hq">{children}</BrowserRouter>;
import { ThemeProvider } from "@/hooks/use-theme";
import { AuthProvider } from "@/contexts/auth.context";
import { SSEProvider } from "@/contexts/sse.context";
import { SudoProvider } from "@/contexts/sudo.context";
import { ProtectedRoute, GuestRoute } from "@/components/auth/ProtectedRoute";
import { AppNavigationBridge } from "@/components/shared/app-navigation-bridge";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Avoid re-running queries on every
      // window focus; serve cached data as fresh for a short window. Invalidations
      // (mutations + SSE) still refetch immediately when data actually changes.
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    },
  },
});

const App = () => (
  <QueryClientProvider client={queryClient}>
    <AuthProvider>
      <SudoProvider>
      <SSEProvider>
          <ThemeProvider defaultTheme="dark" storageKey="allye-ui-theme">
          <TooltipProvider>
            <Router>
            <RootToaster />
            <DeepLinkForwarder />
            <AppNavigationBridge />
            <PwaBridge />
            <SwMessageBridge />
            {/*
              Every route renders through <UiRoute id> (the registered v2 screen of that route group) and
              the app layout through <VersionedLayout> (the v2 shell). Ids come only from ROUTE_IDS;
              route-ids.test.ts checks each id against the route path. Child routes of an Outlet group
              (project tabs, KB, memories) only declare their paths: the group screen owns its tabs and
              follows the parent's UiRoute (BR-10). Guards (ProtectedRoute, GuestRoute) wrap the screens.
            */}
            <Routes>
              {/* Protected Routes */}
              <Route element={<ProtectedRoute />}>
                <Route element={<VersionedLayout />}>
                  <Route path="/" element={<UiRoute id={ROUTE_IDS.dashboard} />} />
                  <Route path="/my-work" element={<UiRoute id={ROUTE_IDS.myWork} />} />
                  <Route path="/projects" element={<UiRoute id={ROUTE_IDS.projects} />} />
                  <Route path="/projects/:projectKey" element={<UiRoute id={ROUTE_IDS.project} />}>
                    <Route index element={<Navigate to="overview" replace />} />
                    <Route path="overview" />
                    <Route path="specs" />
                    <Route path="tasks" />
                    <Route path="settings" />
                  </Route>
                  <Route path="/projects/:projectKey/epics/:epicKey" element={<UiRoute id={ROUTE_IDS.epic} />} />
                  <Route path="/projects/:projectKey/specs/:specKey" element={<UiRoute id={ROUTE_IDS.spec} />} />
                  <Route path="/projects/:projectKey/tasks/:taskKey" element={<UiRoute id={ROUTE_IDS.task} />} />
                  {/* Knowledge base: one route group; KbScreen owns the tree below /kb. */}
                  <Route path="/kb" element={<UiRoute id={ROUTE_IDS.kb} />}>
                    <Route index />
                    <Route path="search" />
                    <Route path="trash/:spaceKey" />
                    <Route path=":spaceKey" element={<Navigate to="/kb" replace />} />
                    <Route path=":spaceKey/:slugAndShortId" />
                  </Route>
                  <Route path="/todos" element={<UiRoute id={ROUTE_IDS.todos} />} />
                  <Route path="/live" element={<UiRoute id={ROUTE_IDS.live} />} />
                  <Route path="/memories" element={<UiRoute id={ROUTE_IDS.memories} />}>
                    <Route index element={<Navigate to="/memories/graph-v2" replace />} />
                    <Route path="dashboard" />
                    <Route path="browse" />
                    <Route path="graph" />
                    <Route path="graph-v2" />
                  </Route>
                  <Route path="/skills" element={<UiRoute id={ROUTE_IDS.skills} />} />
                  <Route path="/skills/:id" element={<UiRoute id={ROUTE_IDS.skills} />} />
                  <Route path="/team" element={<UiRoute id={ROUTE_IDS.team} />} />
                  <Route path="/settings" element={<UiRoute id={ROUTE_IDS.settings} />} />
                  <Route path="/organization" element={<UiRoute id={ROUTE_IDS.organization} />} />

                  <Route path="/api-catalog" element={<UiRoute id={ROUTE_IDS.apiCatalog} />} />
                  <Route path="/api-catalog/manage" element={<UiRoute id={ROUTE_IDS.apiCatalogManage} />} />
                  <Route path="/api-catalog/:slug" element={<UiRoute id={ROUTE_IDS.apiCatalogView} />} />
                  <Route path="/api-catalog/:slug/edit" element={<UiRoute id={ROUTE_IDS.apiCatalogEdit} />} />
                  {/* Removed modules: old links land on their replacement inside the app. */}
                  <Route path="/work-items" element={<UiRoute id={ROUTE_IDS.legacyRedirects} />} />
                  <Route path="/work-items/:key/*" element={<UiRoute id={ROUTE_IDS.legacyRedirects} />} />
                  <Route path="/boards/*" element={<UiRoute id={ROUTE_IDS.legacyRedirects} />} />
                  <Route path="/sprints/*" element={<UiRoute id={ROUTE_IDS.legacyRedirects} />} />
                  <Route path="/analytics/*" element={<UiRoute id={ROUTE_IDS.legacyRedirects} />} />
                  <Route path="*" element={<UiRoute id={ROUTE_IDS.notFound} />} />
                </Route>
              </Route>

              {/* Terms acceptance (ALY-244.3): needs the session, renders outside the shell */}
              <Route element={<ProtectedRoute />}>
                <Route path="/accept-terms" element={<UiRoute id={ROUTE_IDS.acceptTerms} />} />
              </Route>

              {/* Public Routes — redirect to / if already authenticated */}
              <Route path="/login" element={<GuestRoute><UiRoute id={ROUTE_IDS.login} /></GuestRoute>} />
              <Route path="/create-account" element={<GuestRoute><UiRoute id={ROUTE_IDS.createAccount} /></GuestRoute>} />
              <Route path="/redeem-invite" element={<GuestRoute><UiRoute id={ROUTE_IDS.redeemInvite} /></GuestRoute>} />
              <Route path="/auth/callback" element={<UiRoute id={ROUTE_IDS.authCallback} />} />
              <Route path="/forgot-password" element={<UiRoute id={ROUTE_IDS.forgotPassword} />} />
              <Route path="/reset-password" element={<UiRoute id={ROUTE_IDS.resetPassword} />} />
              <Route path="/accept-invite" element={<UiRoute id={ROUTE_IDS.acceptInvite} />} />
              <Route path="/verify-email" element={<UiRoute id={ROUTE_IDS.verifyEmail} />} />
              <Route path="/mfa/setup" element={<UiRoute id={ROUTE_IDS.mfaSetup} />} />
              <Route path="/mfa/verify" element={<UiRoute id={ROUTE_IDS.mfaVerify} />} />
              <Route path="/oauth/consent" element={<UiRoute id={ROUTE_IDS.oauthConsent} />} />
            </Routes>
          </Router>
        </TooltipProvider>
      </ThemeProvider>
      </SSEProvider>
      </SudoProvider>
    </AuthProvider>
  </QueryClientProvider>
);

export default App;
