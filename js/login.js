// CoBoard — Login Window Logic (Supabase Auth)
document.addEventListener("DOMContentLoaded", async () => {
    const auth = window.CoBoardAuth;
    const form = document.getElementById("login-form");
    const emailInput = document.getElementById("email");
    const passwordInput = document.getElementById("password");
    const loginBtn = document.getElementById("login-btn");
    const alertBox = document.getElementById("login-alert");
    const toggleBtn = document.getElementById("toggle-password");

    function showAlert(message, type = "error") {
        alertBox.className = `cb-alert cb-alert-${type}`;
        alertBox.textContent = message;
        alertBox.hidden = false;
    }

    function clearAlert() {
        alertBox.hidden = true;
        alertBox.textContent = "";
    }

    if (!auth) {
        showAlert("Failed to load authentication library. Check your internet connection and refresh.");
        loginBtn.disabled = true;
        return;
    }

    // Show message if redirected after deactivation
    const params = new URLSearchParams(window.location.search);
    if (params.get("reason") === "deactivated") {
        showAlert("Your account has been deactivated by an administrator. Please contact the admin to reactivate it.");
    }

    // Toggle password visibility
    toggleBtn.addEventListener("click", () => {
        const isHidden = passwordInput.type === "password";
        passwordInput.type = isHidden ? "text" : "password";
        toggleBtn.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
        toggleBtn.querySelector(".material-symbols-outlined").textContent = isHidden ? "visibility_off" : "visibility";
    });

    // Skip login if already signed in and active
    try {
        const { data } = await auth.client.auth.getSession();
        if (data.session) {
            const profile = await auth.fetchProfile(data.session.user.id);
            if (profile && profile.is_active) {
                window.location.replace(profile.role === "admin" ? "admin.html" : "index.html");
                return;
            }
            if (profile && profile.is_active === false) {
                await auth.client.auth.signOut();
                showAlert("Your account has been deactivated by an administrator. Please contact the admin to reactivate it.");
            }
        }
    } catch {
        // Stay on login page if session check fails (e.g. schema not initialized yet)
    }

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        clearAlert();

        const email = emailInput.value.trim().toLowerCase();
        const password = passwordInput.value;

        if (!email || !password) {
            showAlert("Please enter both your email address and password.");
            return;
        }

        loginBtn.disabled = true;
        loginBtn.textContent = "Signing in…";

        try {
            const { data, error } = await auth.client.auth.signInWithPassword({ email, password });

            if (error) {
                if (/invalid login credentials/i.test(error.message)) {
                    showAlert("Invalid email or password. Please try again.");
                } else if (/email not confirmed/i.test(error.message)) {
                    showAlert("This account's email is not confirmed yet. Enable 'Auto Confirm User' in Supabase Auth.");
                } else {
                    showAlert(error.message);
                }
                return;
            }

            const profile = await auth.fetchProfile(data.user.id);
            if (!profile) {
                await auth.client.auth.signOut();
                showAlert("Account profile missing. Run supabase/schema.sql in your Supabase SQL Editor first.", "warning");
                return;
            }

            if (profile.is_active === false) {
                await auth.client.auth.signOut();
                showAlert("Your account has been deactivated by an administrator. Please contact the admin to reactivate it.");
                return;
            }

            window.location.replace(profile.role === "admin" ? "admin.html" : "index.html");
        } catch (err) {
            console.error("Login error:", err);
            if (/relation .*profiles.* does not exist/i.test(err.message || "")) {
                showAlert("Database tables are not set up yet. Run supabase/schema.sql in Supabase SQL Editor.", "warning");
            } else {
                showAlert("Unable to sign in right now. Check your internet connection and try again.");
            }
        } finally {
            loginBtn.disabled = false;
            loginBtn.textContent = "Sign in";
        }
    });
});
