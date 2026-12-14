import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Route, Routes } from 'react-router';
import { Toaster } from '@/components/ui/sonner.js';
import { RequireAuth } from '@/components/RequireAuth.js';
import { ThemeProvider } from '@/lib/theme.js';
import { queryClient } from '@/lib/queryClient.js';
import AssistantIndexPage from '@/pages/AssistantIndexPage.js';
import AssistantPage from '@/pages/AssistantPage.js';
import LoginPage from '@/pages/LoginPage.js';
import VerifyPage from '@/pages/VerifyPage.js';

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/auth/verify" element={<VerifyPage />} />
            <Route
              path="/"
              element={
                <RequireAuth>
                  <AssistantIndexPage />
                </RequireAuth>
              }
            />
            <Route
              path="/assistants/:slug"
              element={
                <RequireAuth>
                  <AssistantPage />
                </RequireAuth>
              }
            />
          </Routes>
        </BrowserRouter>
        <Toaster />
      </ThemeProvider>
    </QueryClientProvider>
  );
}
