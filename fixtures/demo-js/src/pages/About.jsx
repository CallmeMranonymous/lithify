import React from "react";
import { Card } from "../components/Card.jsx";
import { formatDate } from "../lib/format.js";

export function About({ buildDate }) {
  return (
    <Card title="About">
      <p>A tiny demo JavaScript app that Lithify migrates to TypeScript.</p>
      <p>Built on {formatDate(buildDate)}.</p>
    </Card>
  );
}
