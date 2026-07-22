import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';

interface Props {
  children: React.ReactNode;
}

const ProtectedRoute: React.FC<Props> = ({ children }) => {
  const { isAuthenticated, restoring } = useAuth();
  // The session lives in localStorage and is read back in an effect, i.e. one
  // commit AFTER the first render. Redirecting during that frame is what used
  // to throw you back to /dashboard whenever you reloaded a deep link.
  if (restoring) return null;
  return isAuthenticated ? children : <Navigate to="/login" replace />;
};

export default ProtectedRoute;
