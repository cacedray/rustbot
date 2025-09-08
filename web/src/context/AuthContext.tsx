import React, { createContext, useContext, useState, useEffect } from "react";
import { loginApi, registerApi, getUser } from "../services/authService";
import { closeWebSocket } from "../services/botservices";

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
    if (data) {
      setToken(data.token);
      setAuthenticated(true);
      localStorage.setItem("authToken", data.token);
      localStorage.setItem("userName", userName);
      return "success";
    }
    if (data === null){
      return "api"
    }
    return "pw";
  };

  const register = async (userName: string, password: string, authCode: string) => {
    const data = await registerApi(userName, password, authCode);
    return data === 200;
  };

  const logout = () => {
    setToken(null);
    setAuthenticated(false);
    localStorage.removeItem("authToken");
    localStorage.removeItem("userName")
    closeWebSocket();
  };

  useEffect(() => {
    const saved = localStorage.getItem("authToken");
    if (!saved) {
      logout()
      return;
    }

    getUser(saved).then((username) => {
      if (username) {
        setToken(saved);
        localStorage.setItem("userName", username);
        setAuthenticated(true);
      } else {
        logout();
      }
    });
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
