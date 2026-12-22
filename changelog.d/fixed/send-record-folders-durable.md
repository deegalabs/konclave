- **A send record's folders are made durable at every level.**
  The folders that hold a payment's send record are confirmed on disk at each level, up to the top
  of the volume that holds them, when the record is written and when the volume is checked before
  the devices sign. The hosted coordinator also checks them at boot.
