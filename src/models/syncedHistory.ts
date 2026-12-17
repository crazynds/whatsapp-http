import sequelize from "../lib/sequelize";
import { DataTypes } from "@sequelize/core";

/**
 * Histórico que o celular manda ao parear. Fica guardado aqui e só vai para o
 * webhook quando alguém pede; expira junto com a janela de uma semana.
 */
const SyncedHistory = sequelize.define("syncedHistory", {
  clientId: {
    type: DataTypes.STRING,
    primaryKey: true,
  },
  messageId: {
    type: DataTypes.STRING,
    primaryKey: true,
  },
  messageTimestamp: {
    type: DataTypes.INTEGER,
    allowNull: false,
  },
  message: {
    type: DataTypes.TEXT,
    allowNull: false,
  },
});

export default SyncedHistory;
