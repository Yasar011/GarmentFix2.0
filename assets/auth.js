// Simple demo login (prototype only - anyone can read these in the page source).
// For real use, switch to Firebase Authentication + locked database rules.
const USERS = {
  admin:  { password: "123", role: "admin",  home: "admin.html"  },
  needle: { password: "123", role: "needle", home: "needle.html" },
  maintenance: { password: "123", role: "maintenance", home: "maintenance.html" }
};

export function login(username, password) {
  const user = USERS[(username || "").trim().toLowerCase()];
  if (!user || user.password !== password) return null;
  sessionStorage.setItem("gf_role", user.role);
  sessionStorage.setItem("gf_user", username.trim().toLowerCase());
  return user.home;
}

// Call at the top of a page: sends you back to the login page if not allowed
export function requireRole(...roles) {
  const role = sessionStorage.getItem("gf_role");
  if (!roles.includes(role)) {
    location.replace("index.html");
    throw new Error("Not logged in");
  }
  return role;
}

export function currentUser() {
  return sessionStorage.getItem("gf_user") || "";
}

export function logout() {
  sessionStorage.clear();
  location.replace("index.html");
}
