import React from "react";
import PropTypes from "prop-types";

export function Button({ label, onClick, disabled, variant }) {
  const className = `btn btn-${variant}`;
  return (
    <button type="button" className={className} onClick={onClick} disabled={disabled}>
      {label}
    </button>
  );
}

Button.propTypes = {
  label: PropTypes.string.isRequired,
  onClick: PropTypes.func,
  disabled: PropTypes.bool,
  variant: PropTypes.oneOf(["primary", "secondary"]),
};

Button.defaultProps = {
  disabled: false,
  variant: "primary",
};
