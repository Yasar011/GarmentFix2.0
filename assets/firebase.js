// Firebase connection (web config from the Firebase console - safe to be public)
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getDatabase, ref, onValue, query, orderByKey, limitToLast, update, serverTimestamp, off
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyBUbE6WtnWnHQsCul_5bDDPHz78jlaHCxs",
  authDomain: "apparel-maintenance.firebaseapp.com",
  databaseURL: "https://apparel-maintenance-default-rtdb.firebaseio.com",
  projectId: "apparel-maintenance",
  storageBucket: "apparel-maintenance.firebasestorage.app",
  messagingSenderId: "716246308986",
  appId: "1:716246308986:web:0f5f33db9c65ffba1543c3"
};

export const app = initializeApp(firebaseConfig);
export const db = getDatabase(app);
export { ref, onValue, query, orderByKey, limitToLast, update, serverTimestamp, off };

// Database layout written by the ESP32
export const PATHS = {
  live: "garmentfix/live",            // garmentfix/live/<machine>      (every 1 s)
  history: "garmentfix/history",      // garmentfix/history/<machine>   (every 30 s + state changes)
  requests: "garmentfix/requests"     // needle / emergency button requests
};

// Server clock offset, so "last seen" is right even if the PC clock is off
let serverOffset = 0;
onValue(ref(db, ".info/serverTimeOffset"), (s) => { serverOffset = s.val() || 0; });
export const serverNow = () => Date.now() + serverOffset;

// Connection indicator
export function watchConnection(cb) {
  onValue(ref(db, ".info/connected"), (s) => cb(!!s.val()));
}
