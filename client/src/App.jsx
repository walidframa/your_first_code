import { Routes, Route } from 'react-router';
import Login from './pages/Login';
import SupportEntry from './pages/SupportEntry';
import Lookup from './pages/Lookup';
import Layout from './components/Layout';
import ProtectedRoute from './components/ProtectedRoute';
import ActivityIndicator from './components/ActivityIndicator';

export default function App() {
  return (
    <>
      {/* Above every route, signed in or not: the sign-in screen waits on the
          server too. */}
      <ActivityIndicator />
    <Routes>
      <Route path="/login" element={<Login />} />
      {/* Outside the protected block on purpose: this is the route that *makes*
          somebody signed in, so requiring a session to reach it would be a door
          that can only be opened from inside. */}
      <Route path="/support" element={<SupportEntry />} />
      {/* Signed in, but outside the shell on purpose: a page that is nothing
          but a search box, for checking an item with a customer waiting. */}
      <Route
        path="/lookup"
        element={
          <ProtectedRoute>
            <Lookup />
          </ProtectedRoute>
        }
      />

      {/*
        * Everything inside the shell. A splat, because the shell renders the
        * screens itself — one per open tab, each matched against its own
        * address — rather than through an outlet. See components/TabPanes.jsx.
        */}
      <Route
        path="/*"
        element={
          <ProtectedRoute>
            <Layout />
          </ProtectedRoute>
        }
      />
    </Routes>
    </>
  );
}
