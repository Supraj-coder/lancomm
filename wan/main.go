// The desktop app runs this beside itself and gives it its settings as one line of input.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"

	"lancomm/wan/link"
)

func main() {
	line, _ := bufio.NewReader(os.Stdin).ReadBytes('\n')
	var cfg link.Config
	err := json.Unmarshal(line, &cfg)
	if err == nil {
		err = link.Run(cfg)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
