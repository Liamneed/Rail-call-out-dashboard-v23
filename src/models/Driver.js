const mongoose = require('mongoose');

module.exports = mongoose.model('Driver', new mongoose.Schema({
  callsign: { type: String, unique: true },
  name: { type: String, default: '' },
  telephone: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now }
}));
