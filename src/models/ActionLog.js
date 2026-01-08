const mongoose = require('mongoose');
module.exports = mongoose.model('ActionLog', new mongoose.Schema({
  ts: Date,
  action: String,
  listType: String,
  driverId: mongoose.Schema.Types.ObjectId,
  callsignSnapshot: String,
  nameSnapshot: String,
  performedBy: String,
  meta: Object
}));
