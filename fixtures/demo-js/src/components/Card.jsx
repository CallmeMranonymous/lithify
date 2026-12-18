import React from "react";
import PropTypes from "prop-types";
import { Button } from "./Button.jsx";

export function Card({ title, children, actionLabel, onAction }) {
  return (
    <section className="card">
      <header className="card-header">
        <h3>{title}</h3>
      </header>
      <div className="card-body">{children}</div>
      {actionLabel ? (
        <footer className="card-footer">
          <Button label={actionLabel} onClick={onAction} />
        </footer>
      ) : null}
    </section>
  );
}

Card.propTypes = {
  title: PropTypes.string.isRequired,
  children: PropTypes.node,
  actionLabel: PropTypes.string,
  onAction: PropTypes.func,
};
