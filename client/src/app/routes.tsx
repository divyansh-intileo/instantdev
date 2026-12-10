import { createBrowserRouter } from 'react-router'
import { Shell } from '../components/Shell'
import { AuthPage, DeviceApprovePage } from '../features/auth/AuthPages'
import { OnboardingPage } from '../features/onboarding/OnboardingPage'
import { DashboardPage } from '../features/dashboard/DashboardPage'
import { TaskDetailPage } from '../features/tasks/TaskDetailPage'
import { ApprovalsPage } from '../features/approvals/ApprovalsPage'
import { UsagePage } from '../features/usage/UsagePage'
import { SettingsPage } from '../features/settings/SettingsPage'

export const router = createBrowserRouter([
  { path: '/auth', Component: AuthPage },
  { path: '/device', Component: DeviceApprovePage },
  { path: '/onboarding', Component: OnboardingPage },
  {
    path: '/',
    Component: Shell,
    children: [
      { index: true, Component: DashboardPage },
      { path: 'tasks/:id', Component: TaskDetailPage },
      { path: 'approvals', Component: ApprovalsPage },
      { path: 'usage', Component: UsagePage },
      { path: 'settings', Component: SettingsPage },
    ],
  },
])
