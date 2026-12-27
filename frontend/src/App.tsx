import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { CockpitPage } from './pages/CockpitPage';
import { IncidentHomePage, IncidentRoomPage, JoinIncidentPage } from './pages/IncidentPage';

export function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<IncidentHomePage />} />
        <Route path="/join/:joinToken" element={<JoinIncidentPage />} />
        <Route path="/incident/:incidentId" element={<IncidentRoomPage />} />
        <Route path="/cockpit" element={<CockpitPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}
