process.on('message', (signal) => process.emit(signal));
await import(process.argv[2]);
process.disconnect();
