// The Android app cannot count on a second program staying alive, so there this is a library.
package main

/*
#cgo LDFLAGS: -llog
*/
import "C"

import (
	"encoding/json"

	"lancomm/wan/link"
)

//export WanStart
func WanStart(settings *C.char) {
	var cfg link.Config
	if json.Unmarshal([]byte(C.GoString(settings)), &cfg) == nil {
		go link.Run(cfg)
	}
}

func main() {}
