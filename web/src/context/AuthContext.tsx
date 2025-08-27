import React, { createContext, useContext, useState, useEffect } from "react";
import { loginApi, registerApi } from "../services/authService";

interface AuthContextType {
  isAuthenticated: boolean;
  token: string | null;
  login: (userName: string, password: string) => Promise<string>;
  register: (userName: string, password: string, authCode: string) => Promise<boolean>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isAuthenticated, setAuthenticated] = useState(false);
  const [token, setToken] = useState<string | null>(null);

  const login = async (userName: string, password: string) => {
    const data = await loginApi(userName, password);
    if (data?.token) {
      setToken(data.token);
      setAuthenticated(true);
      sessionStorage.setItem("authToken", data.token);
      return "success";
    }
    if (data === null){
      return "api"
    }
    return "pw";
  };

  const register = async (userName: string, password: string, authCode: string) => {
    const data = await registerApi(userName, password, authCode);
    return data?.success === true;
  };

  const logout = () => {
    setToken(null);
    setAuthenticated(false);
    sessionStorage.removeItem("authToken");
  };

  useEffect(() => {
    const saved = sessionStorage.getItem("authToken");
    if (saved) {
      setToken(saved);
      setAuthenticated(true);
    }
  }, []);

  return (
    <AuthContext.Provider value={{ isAuthenticated, token, login, register, logout }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
};
