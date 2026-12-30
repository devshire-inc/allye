// Shared harness of the task screen tests (ALY-72.9). Not a test file: vi.mock calls stay in each test file.
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useSearchParams } from "react-router-dom";
import type { ReactNode } from "react";

import { ConfirmProvider, Toaster } from "@v2/ui";

import { TaskDrawer } from "../task/TaskDrawer";
import { TaskScreen } from "../TaskScreen";

export function Where() {
  const { pathname, search, hash } = useLocation();
  return <output data-testid="where">{`${pathname}${search}${hash}`}</output>;
}

export function renderTaskScreen(path = "/projects/ALY/tasks/ALY-1.1", extra?: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <ConfirmProvider>
            <Toaster />
            <Routes>
              <Route path="/projects/:projectKey/tasks/:taskKey" element={<TaskScreen />} />
              <Route path="/projects/:projectKey/tasks" element={<p>Tasks list</p>} />
              <Route path="/projects/:projectKey/specs/:specKey" element={<p>Spec page</p>} />
            </Routes>
            <Where />
            {extra}
          </ConfirmProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

/** The mount contract of ProjectGroup / SpecView / EpicView: `?task=KEY` renders the drawer. */
function DrawerHost({ canUpdate }: { canUpdate: boolean }) {
  const [params, setParams] = useSearchParams();
  const taskKey = params.get("task");
  if (!taskKey) return <p>Drawer closed</p>;
  return (
    <TaskDrawer
      projectKey="ALY"
      taskKey={taskKey}
      canUpdate={canUpdate}
      onClose={() =>
        setParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.delete("task");
            return next;
          },
          { replace: true },
        )
      }
    />
  );
}

export function renderTaskDrawer(path = "/projects/ALY/specs/ALY-1?task=ALY-1.1", canUpdate = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ConfirmProvider>
          <Toaster />
          <Routes>
            <Route path="/projects/:projectKey/specs/:specKey" element={<DrawerHost canUpdate={canUpdate} />} />
            <Route path="/projects/:projectKey/tasks/:taskKey" element={<p>Task page</p>} />
          </Routes>
          <Where />
        </ConfirmProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
