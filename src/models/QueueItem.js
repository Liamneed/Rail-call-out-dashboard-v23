const mongoose = require('mongoose');
module.exports = mongoose.model('QueueItem', new mongoose.Schema({
  listType: { type: String, enum: ['HACKNEY','MPV'] },
  driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
  position: Number,
  inList: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now }
}));
