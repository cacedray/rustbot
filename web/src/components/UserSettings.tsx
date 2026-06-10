import { useState, useEffect } from "react";
import { useBots } from "../context/BotsContext";
import { useAuth } from "../context/AuthContext";
import ToggleSwitch from "./ToggleSwitch";

interface UserSettingsProps {
}

const UserSettings: React.FC<UserSettingsProps> = ({ }) => {
    const [usrSettingsState, setusrSettingsState] = useState<"open" | "closed">("closed");
    const [listenState, setListenState] = useState<boolean>(false);
    const { uploadJson, savedJson, startListen, getFcmState } = useBots();
    const { token } = useAuth();

    const [selectedFile, setSelectedFile] = useState<File | null>(null);


    useEffect(() => {
        if (usrSettingsState !== "open") return;

        const loadSavedJson = async () => {
            try {
                const jsonText = await savedJson(token);
                const fcmState = await getFcmState(token);
                setListenState(fcmState);

                if (!jsonText) return;

                const blob = new Blob([jsonText], { type: "application/json" });
                const file = new File([blob], "saved.json", { type: "application/json" });

                setSelectedFile(file);
            } catch (err) {
                console.error("Failed to load saved JSON:", err);
            }
        };

        loadSavedJson(); // call async wrapper
    }, [usrSettingsState, savedJson, getFcmState, token]);

    const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0] || null;
        setSelectedFile(file);
    };

    const callStartListen = async () => {
        if (!selectedFile) return;

        const result = await startListen(token);
        setListenState(result);
    };

    const toggleListen = () => {
        callStartListen();
    }

    const handleUploadClick = () => {
        if (!selectedFile) return;

        const reader = new FileReader();
        reader.onload = () => {
            uploadJson(reader.result as string, token);
        };

        reader.readAsText(selectedFile);
    };

    return (
        <div>
            <button
                onClick={() => setusrSettingsState("open")}
                style={{
                    fontSize: "24px",
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                }}
            >
                ⚙️
            </button>
            <div>
                {usrSettingsState === "open" && (
                    <div
                        style={{
                            position: "fixed",
                            top: "50%",
                            left: "50%",
                            transform: "translate(-50%, -50%)",
                            width: "420px",
                            minHeight: "260px",
                            background: "#1f1f1f",
                            padding: "25px",
                            borderRadius: "12px",
                            border: "1px solid #333",
                            boxShadow: "0 6px 30px rgba(0,0,0,0.5)",
                            color: "#fff",
                            zIndex: 9999,
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "stretch", // Stretch children to full width
                            justifyContent: "flex-start", // Start at the top
                        }}
                    >
                        <button
                            onClick={() => setusrSettingsState("closed")}
                            style={{
                                position: "absolute",
                                top: "12px",
                                right: "12px",
                                background: "transparent",
                                border: "none",
                                fontSize: "22px",
                                cursor: "pointer",
                                color: "#ccc",
                            }}
                        >
                            ✕
                        </button>

                        <h1 style={{
                            textAlign: "center",
                            marginBottom: "20px",
                            color: "#ff4d4d",
                            marginTop: 0,
                        }}>
                            User Settings
                        </h1>

                        <div style={{
                            flex: 1,
                            display: "flex",
                            flexDirection: "column",
                            justifyContent: "center",
                            alignItems: "center",
                        }}>
                            {/* Hidden real input */}
                            <input
                                id="hidden-file-input"
                                type="file"
                                accept=".json"
                                onChange={handleFileSelect}
                                style={{ display: "none" }}
                            />

                            {/* Display box */}
                            <div
                                onClick={() => document.getElementById("hidden-file-input")?.click()} 
                                style={{
                                width: "80%",
                                padding: "12px",
                                background: "#2a2a2a",
                                border: "1px solid #444",
                                borderRadius: "6px",
                                color: "#fff",
                                textAlign: "center",
                                marginBottom: "15px",
                                fontSize: "14px",
                            }}>
                                {selectedFile ? selectedFile.name : "No file selected"}
                            </div>
                        </div>
                        <ToggleSwitch onToggle={toggleListen} isOn={listenState} />

                        {/* Full-width bottom button */}
                        <button
                            onClick={handleUploadClick}
                            disabled={!selectedFile}
                            style={{
                                width: "100%",
                                padding: "15px 0",
                                background: selectedFile ? "#ff4d4d" : "#663333",
                                border: "none",
                                borderRadius: "12px",
                                cursor: selectedFile ? "pointer" : "not-allowed",
                                fontSize: "17px",
                                color: "#fff",
                                transition: "0.2s",
                                marginTop: "20px",
                            }}
                        >
                            Upload
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
};

export default UserSettings;