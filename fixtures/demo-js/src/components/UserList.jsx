import React from "react";
import PropTypes from "prop-types";
import { useFetch } from "../hooks/useFetch.js";
import { Card } from "./Card.jsx";
import { formatCurrency } from "../lib/format.js";

function UserRow({ user }) {
  return (
    <tr>
      <td>{user.name}</td>
      <td>{user.email}</td>
      <td>{formatCurrency(user.balance, user.currency)}</td>
    </tr>
  );
}

UserRow.propTypes = {
  user: PropTypes.shape({
    name: PropTypes.string,
    email: PropTypes.string,
    balance: PropTypes.number,
    currency: PropTypes.string,
  }).isRequired,
};

export function UserList({ endpoint }) {
  const { data, loading, error } = useFetch(endpoint);

  if (loading) return <p>Loading…</p>;
  if (error) return <p>Could not load users.</p>;

  const users = data?.users ?? [];
  return (
    <Card title="Users">
      <table>
        <tbody>
          {users.map((user) => (
            <UserRow key={user.email} user={user} />
          ))}
        </tbody>
      </table>
    </Card>
  );
}

UserList.propTypes = {
  endpoint: PropTypes.string.isRequired,
};
