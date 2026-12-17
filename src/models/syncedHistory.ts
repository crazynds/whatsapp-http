import sequelize from "../lib/sequelize";
import { DataTypes } from "@sequelize/core";

/**
 * Histórico que o celular manda ao parear. Fica guardado aqui e só vai para o
 * webhook quando o backend pede; expira junto com a janela de uma semana.
 */
// Nome diferente da primeira versão (`syncedHistory`): alterar a chave daquela
// tabela já criada poderia impedir o serviço de subir.
const SyncedHistory = sequelize.define("historyMessage", {
  // `clientId:messageId` numa coluna só: com chave composta, o `sync({ alter })`
  // do SQLite torna cada coluna única e sobra uma mensagem por client.
  id: {
    type: DataTypes.STRING,
    primaryKey: true,
  },
  clientId: {
    type: DataTypes.STRING,
    allowNull: false,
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
