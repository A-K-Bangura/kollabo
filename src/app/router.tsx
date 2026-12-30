import { createBrowserRouter, Navigate } from 'react-router'
import { AppShell } from '@/components/layout/AppShell'
import { CalendarPage } from '@/features/calendar/CalendarPage'
import { CollabosPage } from '@/features/collabos/CollabosPage'
import { JoinPage } from '@/features/enrollment/JoinPage'
import { LandingPage } from '@/features/landing/LandingPage'
import { CreateCollaboPage } from '@/features/projects/CreateCollaboPage'
import { ResourcesPage } from '@/features/resources/ResourcesPage'
import { MemberGate, ProjectGate } from '@/features/session/gates'
import { WhoAreYouPage } from '@/features/session/WhoAreYouPage'
import { SuspendedPage } from '@/features/suspended/SuspendedPage'
import { TasksPage } from '@/features/tasks/TasksPage'
import { TeamPage } from '@/features/team/TeamPage'
import { WhatsappStepPage } from '@/features/whatsapp/WhatsappStepPage'
import { TodayPage } from '@/features/today/TodayPage'

export const router = createBrowserRouter([
  { path: '/', element: <LandingPage /> },
  { path: '/new', element: <CreateCollaboPage /> },
  { path: '/suspended', element: <SuspendedPage /> },
  { path: '/collabos', element: <CollabosPage /> },
  // Public: anyone holding a sign-up link, no session needed.
  { path: '/join/:token', element: <JoinPage /> },
  {
    // The admin area is its own chunk, fetched only when someone goes to /admin.
    path: '/admin/*',
    lazy: async () => ({ Component: (await import('@/features/admin/AdminApp')).AdminApp }),
  },
  {
    // Everything below needs a valid project session...
    element: <ProjectGate />,
    children: [
      { path: '/who', element: <WhoAreYouPage /> },
      {
        // ...and the app itself also needs to know who is acting.
        element: <MemberGate />,
        children: [
          // The optional "WhatsApp reminders?" step after joining: a full page of its own, outside the app's navigation.
          { path: '/welcome', element: <WhatsappStepPage /> },
          {
            element: <AppShell />,
            children: [
              { path: '/today', element: <TodayPage /> },
              { path: '/tasks', element: <TasksPage /> },
              { path: '/calendar', element: <CalendarPage /> },
              { path: '/resources', element: <ResourcesPage /> },
              { path: '/team', element: <TeamPage /> },
            ],
          },
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
])
