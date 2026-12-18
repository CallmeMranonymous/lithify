import React from "react";
import { UserList } from "../components/UserList.jsx";
import { useCounter } from "../hooks/useCounter.js";
import { trackName } from "../lib/cycle-a.js";

export function Home() {
  const { count, increment, decrement, reset } = useCounter(0);

  return (
    <main className="home">
      <h1>Dashboard</h1>
      <p>Welcome back, {trackName("home")}.</p>
      <div className="counter">
        <button type="button" onClick={decrement}>−</button>
        <span>{count}</span>
        <button type="button" onClick={increment}>+</button>
        <button type="button" onClick={reset}>reset</button>
      </div>
      <UserList endpoint="/api/users" />
    </main>
  );
}
