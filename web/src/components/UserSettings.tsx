import { useState } from "react";
import { useBots } from "../context/BotsContext";
import { useAuth } from "../context/AuthContext";

interface UserSettingsProps {
}

const UserSettings: React.FC<UserSettingsProps> = ({ }) => {
    const [usrSettingsState, setusrSettingsState] = useState<"open" | "closed">("closed");
    const { uploadJson } = useBots();
    const { token } = useAuth();

    const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = () => {
            try {
                const json = JSON.parse(reader.result as string);
                console.log("Uploaded JSON:", json);
                uploadJson(reader.result as string, token);
            } catch (err) {
                console.error("Invalid JSON file");
            }
        };
        reader.readAsText(file);
    };

    return (
        <div>
            <button onClick={() => setusrSettingsState("open")} />
            <div>
                {usrSettingsState === "open" && (
                    <div
                        style={{
                            position: "fixed",
                            top: "50%",
                            left: "50%",
                            transform: "translate(-50%, -50%)",
                            width: "400px",
                            minHeight: "250px",
                            background: "#ffffff",
                            padding: "20px",
                            borderRadius: "10px",
                            boxShadow: "0 4px 20px rgba(0,0,0,0.2)",
                            zIndex: 9999,
                        }}
                    >
                        {/* Close (X) button */}
                        <button
                            onClick={() => setusrSettingsState("closed")}
                            style={{
                                position: "absolute",
                                top: "10px",
                                right: "10px",
                                background: "transparent",
                                border: "none",
                                fontSize: "20px",
                                cursor: "pointer",
                            }}
                        >
                            ✕
                        </button>

                        {/* Centered Content */}
                        <div
                            style={{
                                position: "absolute",
                                bottom: "20px",
                                left: "50%",
                                transform: "translateX(-50%)",
                                textAlign: "center",
                            }}
                        >
                            <h3>User Settings</h3>

                            <label style={{ marginTop: "10px" }}>
                                Upload JSON File:
                                <input
                                    type="file"
                                    accept=".json"
                                    onChange={handleFileUpload}
                                    style={{ display: "block", marginTop: "10px" }}
                                />
                            </label>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default UserSettings;